import { createClient } from "@supabase/supabase-js";
import { timingSafeEqual, createHash } from "node:crypto";

function verifySecret(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") return false;
  const providedBuffer = Buffer.from(provided, "utf8");
  const expectedBuffer = Buffer.from(expected, "utf8");
  return providedBuffer.length === expectedBuffer.length &&
    timingSafeEqual(providedBuffer, expectedBuffer);
}

function getSupabaseClient() {
  const url = process.env.SUPABASE_URL;
  const secretKey = process.env.SUPABASE_SECRET_KEY;
  if (!url || !secretKey) throw new Error("Supabase environment variables are missing");
  return createClient(url, secretKey, {
    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false }
  });
}

function bearerToken(req) {
  const value = req.headers.authorization || "";
  const match = value.match(/^Bearer\s+(.+)$/i);
  return match ? match[1] : null;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, max-age=0");

  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  try {
    const supabase = getSupabaseClient();

    if (req.method === "GET") {
      const token = bearerToken(req);
      if (!token) return res.status(401).json({ error: "Authentication required" });

      const { data: authData, error: authError } = await supabase.auth.getUser(token);
      if (authError || !authData.user) {
        return res.status(401).json({ error: "Invalid or expired session" });
      }

      const isAdmin = authData.user.app_metadata?.role === "admin";
      // Customer scope is resolved only from the authenticated user's own account row.
      // This query parameter cannot grant global access.
      const customerScope = req.query?.scope === "customer";
      const isGlobalAdminView = isAdmin && !customerScope;
      let query = supabase
        .from("telemetry_readings")
        .select("node_id, hardware_type, metrics, recorded_at, account_id")
        .order("recorded_at", { ascending: false });

      if (!isGlobalAdminView) {
        const { data: account, error: accountError } = await supabase
          .from("customer_accounts")
          .select("account_id")
          .eq("user_id", authData.user.id)
          .maybeSingle();

        if (accountError) {
          console.error("Customer account lookup failed:", accountError.message);
          return res.status(500).json({ error: "Unable to resolve customer account" });
        }
        if (!account) return res.status(403).json({ error: "Customer account is not provisioned" });

        query = query.eq("account_id", account.account_id).limit(1);
      } else {
        // Admins receive the newest reading per node, not a fabricated aggregate.
        query = query.limit(500);
      }

      const { data, error } = await query;
      if (error) {
        console.error("Telemetry read failed:", error.message);
        return res.status(500).json({ error: "Unable to retrieve telemetry" });
      }

      if (!isGlobalAdminView) {
        const latest = data?.[0];
        if (!latest) {
          return res.status(200).json({ status: "No telemetry assigned to this account", last_updated: null });
        }
        return res.status(200).json({
          node_id: latest.node_id,
          hardware_type: latest.hardware_type,
          metrics: latest.metrics,
          last_updated: latest.recorded_at
        });
      }

      const latestByNode = new Map();
      for (const row of data || []) {
        const nodeKey = `${row.account_id ?? "legacy"}:${row.node_id}`;
        if (!latestByNode.has(nodeKey)) {
          latestByNode.set(nodeKey, {
            node_key: nodeKey,
            node_id: row.node_id,
            hardware_type: row.hardware_type,
            metrics: row.metrics,
            last_updated: row.recorded_at,
            account_assigned: Boolean(row.account_id)
          });
        }
      }

      const nodes = Array.from(latestByNode.values());
      return res.status(200).json({
        nodes,
        total_nodes: nodes.length,
        last_updated: nodes[0]?.last_updated ?? null
      });
    }

    let body = req.body;
    if (typeof body === "string") {
      try { body = JSON.parse(body); }
      catch { return res.status(400).json({ error: "Invalid JSON payload" }); }
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return res.status(400).json({ error: "Invalid telemetry payload" });
    }

    // Bound payload size and shape before any database work.
    let serializedBody;
    try { serializedBody = JSON.stringify(body); }
    catch { return res.status(400).json({ error: "Invalid telemetry payload" }); }
    if (Buffer.byteLength(serializedBody, "utf8") > 64 * 1024) {
      return res.status(413).json({ error: "Telemetry payload is too large" });
    }

    if (
      typeof body.node_id !== "string" || !body.node_id.trim() ||
      body.node_id.trim().length > 128 || /[\\x00-\\x1f]/.test(body.node_id) ||
      !body.metrics || typeof body.metrics !== "object" || Array.isArray(body.metrics) ||
      Object.keys(body.metrics).length > 64
    ) {
      return res.status(400).json({ error: "Missing or invalid telemetry data" });
    }

    for (const [key, value] of Object.entries(body.metrics)) {
      if (typeof value === "number" && !Number.isFinite(value)) {
        return res.status(400).json({ error: `Metric "${key}" must be finite` });
      }
      if (typeof value === "string" && value.length > 512) {
        return res.status(400).json({ error: `Metric "${key}" is too long` });
      }
    }

    const boundedPercentMetrics = [
      "cpu_utilization_percent", "ram_utilization_percent",
      "gpu_utilization_percent", "vram_utilization_percent",
      "gpu_engine_peak_utilization_percent"
    ];
    for (const key of boundedPercentMetrics) {
      const value = body.metrics[key];
      if (value != null && (typeof value !== "number" || value < 0 || value > 100)) {
        return res.status(400).json({ error: `Metric "${key}" must be between 0 and 100` });
      }
    }
    const gpuTemp = body.metrics.gpu_temperature_celsius;
    if (gpuTemp != null && (typeof gpuTemp !== "number" || gpuTemp < -50 || gpuTemp > 200)) {
      return res.status(400).json({ error: "GPU temperature is outside the accepted range" });
    }
    const gpuPower = body.metrics.gpu_power_draw_watts;
    if (gpuPower != null && (typeof gpuPower !== "number" || gpuPower < 0 || gpuPower > 1000000)) {
      return res.status(400).json({ error: "GPU power is outside the accepted range" });
    }

    let accountId = null;
    const agentToken = bearerToken(req);

    if (agentToken) {
      const tokenHash = createHash("sha256").update(agentToken).digest("hex");
      const { data: credential, error: credentialError } = await supabase
        .from("agent_credentials")
        .select("id, account_id, node_id")
        .eq("token_hash", tokenHash)
        .is("revoked_at", null)
        .maybeSingle();

      if (credentialError) {
        console.error("Agent credential lookup failed:", credentialError.message);
        return res.status(500).json({ error: "Unable to validate agent credential" });
      }
      if (!credential || credential.node_id !== body.node_id.trim()) {
        return res.status(401).json({ error: "Invalid agent credential or node mismatch" });
      }
      accountId = credential.account_id;
      await supabase
        .from("agent_credentials")
        .update({ last_used_at: new Date().toISOString() })
        .eq("id", credential.id);
    } else {
      const expectedSecret = process.env.TELEMETRY_SECRET;
      if (!expectedSecret) return res.status(500).json({ error: "Server authentication is not configured" });
      if (!verifySecret(body.auth_key, expectedSecret)) return res.status(401).json({ error: "Unauthorized" });
    }

    const { data, error } = await supabase
      .from("telemetry_readings")
      .insert({
        node_id: body.node_id.trim(),
        account_id: accountId,
        site_id: typeof body.site_id === "string" ? body.site_id : null,
        facility_type: typeof body.facility_type === "string" ? body.facility_type : "compute_node",
        hardware_type: typeof body.hardware_type === "string" ? body.hardware_type : null,
        metrics: body.metrics
      })
      .select("node_id, hardware_type, recorded_at")
      .single();

    if (error) {
      console.error("Telemetry insert failed:", error.message);
      return res.status(500).json({ error: "Failed to save telemetry" });
    }

    return res.status(200).json({
      message: "Telemetry saved successfully",
      status: 200,
      node_id: data.node_id,
      last_updated: data.recorded_at
    });
  } catch (error) {
    console.error("Telemetry API error:", error.message);
    return res.status(500).json({ error: "Telemetry service unavailable" });
  }
}
