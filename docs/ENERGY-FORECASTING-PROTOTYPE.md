# Energy Forecasting Agent — Prototype v0

## Status

This is an isolated, experimental forecasting foundation. It includes a read-only Vercel API endpoint, but it is not connected to the live dashboard and has not been deployed or production-validated. It does not modify Supabase data or control hardware.

## Read-only API added

The Vercel function in `api/energy-forecast.js` exposes:

```
GET /api/energy-forecast?node_id=<node>
  &horizon_minutes=60
  &interval_minutes=10
```

- Requires a valid Supabase user access token in `Authorization: Bearer <session>`.
- Resolves a customer account from the verified user session; customer-supplied `account_id` is ignored.
- For an administrator session, requires an explicit `account_id` and `node_id`.
- Reads only rows matching the resolved `account_id` and requested `node_id`.
- Reads the most recent 1,000 telemetry rows and does not write to the database.
- Returns `not_ready` if facility power is missing/insufficient or the latest reading is stale. The live endpoint's freshness limit is capped at 5 minutes and adapts to the observed sampling interval.
- Does not expose credentials, token hashes, or other tenants' readings.

The telemetry table has RLS enabled and no direct client SELECT policy. This endpoint uses the existing server-only Supabase secret key after verifying the user's session, then enforces account and node filters in the server query. Do not move this query into browser code.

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

- Dashboard UI integration
- Historical backtesting and forecast accuracy evaluation
- A verified facility-level power sensor and unit contract
- Model/LLM integration
- Cooling forecast
- Hardware actuation
- Automatic energy-saving claims

## Verified backend and database findings

- The current app uses the Vercel function `api/telemetry.js` as its persistent telemetry ingestion path. It validates registered agent tokens and associates those readings with the credential's `account_id`.
- The separate `src/app/api/telemetry/route.js` file is a legacy-looking Next.js route in this Vite project; do not treat it as the authoritative writer without a deployment check.
- RLS is enabled on `telemetry_readings`. No direct `anon` or `authenticated` SELECT policy was found; the existing server API uses the server-only Supabase key.
- There are 649 telemetry rows in the inspected project. Only 21 are currently account-linked (15 for one node and 6 for another); the older 628 rows have `account_id = NULL`.
- None of the 649 rows has `facility_power_kw` or `facility_power_watts`. The account-linked rows also have null `gpu_power_draw_watts`, so they cannot support even a device-power forecast.
- The two account-linked nodes' readings are from November 30, 2026 and are stale relative to the current date. The new endpoint rejects stale live forecasts.

## Safe next steps

1. Confirm a real facility or device power sensor and its unit/measurement scope.
2. Ensure the telemetry agent sends that metric with a documented meaning and calibration.
3. Collect fresh readings for a single account and node.
4. Run historical walk-forward backtests and compare against the persistence baseline.
5. Only then consider dashboard preview or a more advanced forecasting model.

No paid services or new Supabase projects are required for this prototype.
