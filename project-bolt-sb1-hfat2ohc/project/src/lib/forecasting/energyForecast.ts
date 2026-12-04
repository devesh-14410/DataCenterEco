export interface EnergyTelemetryRow {
  recorded_at: string;
  metrics: Record<string, unknown> | null;
}

export interface EnergyForecastPoint {
  timestamp: string;
  predicted_power_kw: number;
  predicted_energy_kwh_for_interval: number;
}

export interface EnergyForecastResult {
  status: 'ready';
  method: 'persistence_baseline';
  source_metric: 'facility_power_kw' | 'facility_power_watts';
  sample_count: number;
  first_reading_at: string;
  last_reading_at: string;
  median_interval_seconds: number;
  trend: 'rising' | 'falling' | 'stable';
  trend_percent_per_hour: number;
  forecast_horizon_minutes: number;
  forecast: EnergyForecastPoint[];
  forecast_energy_kwh: number;
  warnings: string[];
}

export interface EnergyForecastNotReady {
  status: 'not_ready';
  reason: string;
  warnings: string[];
}

export type EnergyForecastResponse = EnergyForecastResult | EnergyForecastNotReady;

const MIN_SAMPLES = 12;
const POWER_KEYS = ['facility_power_kw', 'facility_power_watts'] as const;

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

/**
 * Creates a conservative persistence-baseline forecast from facility-level
 * power telemetry. It deliberately does not treat CPU/GPU utilization or
 * GPU-only power as whole-facility power.
 *
 * Expected metric: facility_power_kw OR facility_power_watts.
 */
export function forecastFacilityEnergy(
  rows: EnergyTelemetryRow[],
  horizonMinutes = 60,
  intervalMinutes = 10,
): EnergyForecastResponse {
  const warnings: string[] = [];

  if (!Number.isFinite(horizonMinutes) || horizonMinutes <= 0 || horizonMinutes > 24 * 60) {
    return { status: 'not_ready', reason: 'Forecast horizon must be between 1 minute and 24 hours.', warnings };
  }
  if (!Number.isFinite(intervalMinutes) || intervalMinutes <= 0 || intervalMinutes > horizonMinutes) {
    return { status: 'not_ready', reason: 'Forecast interval must be positive and no longer than the horizon.', warnings };
  }

  const samples = rows
    .map((row) => {
      const timestamp = Date.parse(row.recorded_at);
      if (!Number.isFinite(timestamp) || !row.metrics || typeof row.metrics !== 'object') return null;

      const kw = finiteNumber(row.metrics.facility_power_kw);
      const watts = finiteNumber(row.metrics.facility_power_watts);
      const powerKw = kw ?? (watts !== null ? watts / 1000 : null);
      if (powerKw === null || powerKw < 0) return null;

      return { timestamp, powerKw, source: kw !== null ? 'facility_power_kw' as const : 'facility_power_watts' as const };
    })
    .filter((sample): sample is NonNullable<typeof sample> => sample !== null)
    .sort((a, b) => a.timestamp - b.timestamp);

  if (samples.length < MIN_SAMPLES) {
    return {
      status: 'not_ready',
      reason: `Need at least ${MIN_SAMPLES} valid facility power readings; found ${samples.length}.`,
      warnings: ['CPU/GPU utilization and GPU-only power are not substitutes for facility power.'],
    };
  }

  const sourceMetric = samples[samples.length - 1].source;
  const consistentSamples = samples.filter((sample) => sample.source === sourceMetric);
  if (consistentSamples.length < MIN_SAMPLES) {
    return {
      status: 'not_ready',
      reason: 'Facility power readings use inconsistent metric units or fields.',
      warnings: ['Send one consistent facility power metric for every reading.'],
    };
  }

  const intervals = consistentSamples.slice(1).map((sample, index) =>
    (sample.timestamp - consistentSamples[index].timestamp) / 1000
  ).filter((seconds) => seconds > 0);

  if (intervals.length < MIN_SAMPLES - 1) {
    return { status: 'not_ready', reason: 'Readings need distinct, increasing timestamps.', warnings };
  }

  const medianIntervalSeconds = median(intervals);
  if (medianIntervalSeconds <= 0) {
    return { status: 'not_ready', reason: 'Could not determine the telemetry sampling interval.', warnings };
  }

  const maxGap = Math.max(...intervals);
  if (maxGap > medianIntervalSeconds * 3) {
    warnings.push('Telemetry contains gaps greater than 3× the median sampling interval.');
  }

  const values = consistentSamples.map((sample) => sample.powerKw);
  const lastPowerKw = values[values.length - 1];
  const firstPowerKw = values[0];
  const elapsedHours = (consistentSamples[consistentSamples.length - 1].timestamp - consistentSamples[0].timestamp) / 3_600_000;

  if (elapsedHours < 1 / 12) {
    warnings.push('History covers less than 5 minutes; forecast confidence is very low.');
  }
  if (consistentSamples.length < 30) {
    warnings.push('Fewer than 30 valid readings; treat this as an experimental baseline only.');
  }

  // Linear regression is used only to label the recent direction, not to
  // extrapolate power. The actual forecast remains the conservative baseline.
  const meanValue = values.reduce((sum, value) => sum + value, 0) / values.length;
  const meanIndex = (values.length - 1) / 2;
  let numerator = 0;
  let denominator = 0;
  values.forEach((value, index) => {
    numerator += (index - meanIndex) * (value - meanValue);
    denominator += (index - meanIndex) ** 2;
  });
  const slopePerSample = denominator > 0 ? numerator / denominator : 0;
  const slopePerHour = slopePerSample * (3600 / medianIntervalSeconds);
  const trendPercentPerHour = meanValue > 0 ? (slopePerHour / meanValue) * 100 : 0;
  const trend = trendPercentPerHour > 1 ? 'rising' : trendPercentPerHour < -1 ? 'falling' : 'stable';

  const lastTimestamp = consistentSamples[consistentSamples.length - 1].timestamp;
  const forecast: EnergyForecastPoint[] = [];
  let forecastEnergyKwh = 0;

  for (let minute = 0; minute < horizonMinutes; minute += intervalMinutes) {
    const coveredMinutes = Math.min(intervalMinutes, horizonMinutes - minute);
    const intervalHours = coveredMinutes / 60;
    forecastEnergyKwh += lastPowerKw * intervalHours;
    forecast.push({
      timestamp: new Date(lastTimestamp + (minute + coveredMinutes) * 60_000).toISOString(),
      predicted_power_kw: Number(lastPowerKw.toFixed(3)),
      predicted_energy_kwh_for_interval: Number((lastPowerKw * intervalHours).toFixed(4)),
    });
  }

  return {
    status: 'ready',
    method: 'persistence_baseline',
    source_metric: sourceMetric,
    sample_count: consistentSamples.length,
    first_reading_at: new Date(consistentSamples[0].timestamp).toISOString(),
    last_reading_at: new Date(lastTimestamp).toISOString(),
    median_interval_seconds: Number(medianIntervalSeconds.toFixed(2)),
    trend,
    trend_percent_per_hour: Number(trendPercentPerHour.toFixed(2)),
    forecast_horizon_minutes: horizonMinutes,
    forecast,
    forecast_energy_kwh: Number(forecastEnergyKwh.toFixed(4)),
    warnings,
  };
}
