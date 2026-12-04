# Energy Forecasting Agent — Prototype v0

## Status

This is an isolated, experimental forecasting foundation. It is not connected to the live dashboard, the telemetry ingestion endpoint, or customer-facing routes. It does not control hardware and does not change Supabase data.

## What it does

The pure TypeScript function in `src/lib/forecasting/energyForecast.ts`:

1. Accepts timestamped telemetry rows.
2. Reads only facility-level power metrics: `facility_power_kw` or `facility_power_watts`.
3. Validates sample count, timestamps, non-negative values, sampling gaps, and consistent units.
4. Produces a conservative persistence baseline (future power remains at the latest measured facility power).
5. Calculates forecast energy as kWh by integrating the forecast power over each interval.
6. Reports recent trend as context only; it does not extrapolate that trend into the forecast.
7. Returns `not_ready` rather than inventing values when facility power data is absent or insufficient.

## Important data limitation discovered in Supabase

The inspected `public.telemetry_readings` table contains historical rows, but the sampled AMD laptop metrics include CPU/RAM/GPU utilization and null GPU power/temperature/VRAM fields. A read-only database check confirmed that **0 of 649 rows** contain either `facility_power_kw` or `facility_power_watts`; all 649 rows contain a `gpu_power_draw_watts` key, but GPU-only power is not whole-facility power.

Therefore, the existing AMD laptop history is **not currently sufficient for facility energy forecasting**. GPU utilization is not a substitute for facility kW, and GPU-only power is not whole-facility power. The prototype should return `not_ready` for those rows until a genuine facility power meter or a clearly scoped device power sensor supplies valid power readings.

## Input shape

```ts
{
  recorded_at: "2026-11-23T07:28:05.552Z",
  metrics: {
    facility_power_kw: 420
  }
}
```

Alternatively, use `facility_power_watts`; do not mix the two metric fields within one time series.

## Default forecast

- Horizon: 60 minutes
- Output interval: 10 minutes
- Minimum valid readings: 12
- Method: persistence baseline
- Forecast kWh: sum of predicted kW × interval duration in hours

This is a baseline for comparison, not a production-grade predictive model. It must be backtested against later observed readings before anyone relies on its accuracy.

## Not included yet

- Supabase query or credentials
- Tenant/account selection or authorization
- Dashboard UI or API route
- Model/LLM integration
- Cooling forecast
- Hardware actuation
- Automatic energy-saving claims

## Safe next steps

1. Identify the real telemetry ingestion writer and verify how `account_id` is assigned.
2. Review the telemetry table's RLS and server-side access path before connecting any reads.
3. Confirm the correct facility-level power metric and units.
4. Add a read-only, tenant-scoped data adapter.
5. Run historical walk-forward backtests and compare against the persistence baseline.
6. Only then consider a dashboard preview or a more advanced forecasting model.

No paid services or new Supabase projects are required for this prototype.
