import { createClient } from "@supabase/supabase-js";
import { forecastFacilityEnergy } from "../src/lib/forecasting/energyForecast.js";

type ApiRequest = {
  method?: string;
  headers: { authorization?: string };
  query?: Record<string, string | string[] | undefined>;
};

type ApiResponse = {
  setHeader(name: string, value: string): void;
  status(code: number): ApiResponse;
  json(body: unknown): ApiResponse;
};

function send(res: ApiResponse, status: number, body: unknown) {
  return res.status(status).json(body);
}

function queryValue(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function parseBoundedInteger(
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number
): number | null {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) return null;
  return parsed;
}

function getSupabaseClient() {
  const url = process.env.SUPABASE_URL;
  const secretKey = process.env.SUPABASE_SECRET_KEY;
  if (!url || !secretKey) throw new Error("Server-side Supabase configuration is missing");
  return createClient(url, secretKey, {
    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false }
  });
}

export default async function handler(req: ApiRequest, res: ApiResponse) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Vary", "Authorization");

  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return send(res, 405, { error: "Method Not Allowed" });
  }

  const authorization = req.headers.authorization || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) return send(res, 401, { error: "Authentication required" });

  const nodeIdValue = queryValue(req.query?.node_id);
  const nodeId = typeof nodeIdValue === "string" ? nodeIdValue.trim() : "";
  if (!nodeId || nodeId.length > 128) {
    return send(res, 400, { error: "A valid node_id (1–128 characters) is required" });
  }

  const horizonMinutes = parseBoundedInteger(queryValue(req.query?.horizon_minutes), 60, 1, 1440);
  const intervalMinutes = parseBoundedInteger(queryValue(req.query?.interval_minutes), 10, 1, 1440);
  if (horizonMinutes === null || intervalMinutes === null || intervalMinutes > horizonMinutes) {
    return send(res, 400, { error: "Invalid forecast horizon or interval" });
  }

  try {
    const supabase = getSupabaseClient();
    const { data: authData, error: authError } = await supabase.auth.getUser(match[1]);
    if (authError || !authData.user) {
      return send(res, 401, { error: "Invalid or expired session" });
    }

    const user = authData.user;
    const isAdmin = user.app_metadata?.role === "admin";
    let accountId: string;

    if (isAdmin) {
      const requestedAccountId = queryValue(req.query?.account_id);
      if (typeof requestedAccountId !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestedAccountId)) {
        return send(res, 400, { error: "Admin forecasts require a valid account_id and node_id" });
      }
      accountId = requestedAccountId;
    } else {
      // Never accept account_id from a customer request; resolve it from the verified session.
      const { data: account, error: accountError } = await supabase
        .from("customer_accounts")
        .select("account_id")
        .eq("user_id", user.id)
        .maybeSingle();

      if (accountError) {
        console.error("Forecast account lookup failed:", accountError.message);
        return send(res, 500, { error: "Unable to resolve customer account" });
      }
      if (!account) return send(res, 403, { error: "Customer account is not provisioned" });
      accountId = account.account_id;
    }

    // Query only this account + node. Service-role access bypasses RLS, so
    // tenant scoping is enforced explicitly in this server-side query.
    const { data, error } = await supabase
      .from("telemetry_readings")
      .select("recorded_at, metrics")
      .eq("account_id", accountId)
      .eq("node_id", nodeId)
      .order("recorded_at", { ascending: false })
      .limit(1000);

    if (error) {
      console.error("Forecast telemetry read failed:", error.message);
      return send(res, 500, { error: "Unable to retrieve telemetry history" });
    }

    const rows = (data || []).slice().reverse();
    const result = forecastFacilityEnergy(rows, horizonMinutes, intervalMinutes);

    // A mathematically valid forecast from days-old telemetry is not a live forecast.
    // Keep this API conservative: require recent data before returning a ready result.
    if (result.status === "ready" && rows.length >= 2) {
      const timestamps = rows
        .map((row) => Date.parse(row.recorded_at))
        .filter((timestamp) => Number.isFinite(timestamp))
        .sort((a, b) => a - b);
      const intervals = timestamps.slice(1).map((timestamp, index) =>
        (timestamp - timestamps[index]) / 1000
      ).filter((seconds) => seconds > 0);
      const sortedIntervals = [...intervals].sort((a, b) => a - b);
      const middle = Math.floor(sortedIntervals.length / 2);
      const medianIntervalSeconds = sortedIntervals.length
        ? (sortedIntervals.length % 2
          ? sortedIntervals[middle]
          : (sortedIntervals[middle - 1] + sortedIntervals[middle]) / 2)
        : 0;
      const latestTimestamp = timestamps[timestamps.length - 1];
      const ageSeconds = (Date.now() - latestTimestamp) / 1000;
      const freshnessLimitSeconds = Math.min(300, Math.max(60, medianIntervalSeconds * 3));

      if (ageSeconds < -60) {
        return send(res, 200, {
          node_id: nodeId,
          generated_at: new Date().toISOString(),
          status: "not_ready",
          reason: "The latest telemetry timestamp is unexpectedly in the future.",
          warnings: ["Check device clock synchronization before forecasting."]
        });
      }

      if (ageSeconds > freshnessLimitSeconds) {
        return send(res, 200, {
          node_id: nodeId,
          generated_at: new Date().toISOString(),
          status: "not_ready",
          reason: "Latest telemetry is stale; a live forecast requires a recent reading.",
          latest_reading_at: new Date(latestTimestamp).toISOString(),
          telemetry_age_seconds: Math.round(ageSeconds),
          freshness_limit_seconds: Math.round(freshnessLimitSeconds),
          warnings: ["Restart or reconnect the telemetry agent, then request the forecast again."]
        });
      }
    }

    return send(res, 200, {
      node_id: nodeId,
      generated_at: new Date().toISOString(),
      data_scope: "account_and_node",
      ...result
    });
  } catch (error) {
    console.error("Energy forecast API failed:", error instanceof Error ? error.message : "Unknown error");
    return send(res, 500, { error: "Energy forecasting service is unavailable" });
  }
}
