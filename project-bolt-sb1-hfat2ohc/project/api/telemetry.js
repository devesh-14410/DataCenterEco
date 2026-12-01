import { createClient } from "@supabase/supabase-js";
import { timingSafeEqual, createHash } from "node:crypto";

// Vercel's automatic JSON parser can reject/consume some agent POST bodies before
// the handler runs. Read the raw request stream and parse it consistently instead.
export const config = { api: { bodyParser: false } };

async function readJsonBody(req) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (totalBytes > 64 * 1024) {
      const error = new Error("Telemetry request body is too large");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(buffer);
  }
  if (totalBytes === 0) {
    const error = new Error("Empty telemetry request body");
    error.statusCode = 400;
    throw error;
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("Invalid JSON payload");
    error.statusCode = 400;
    throw error;
  }
}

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

function stableEventKey(accountId, nodeId, eventType) {
  const bytes = createHash("sha256")
    .update(`ecovolt:onboarding:${eventType}:${accountId}:${nodeId}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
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

    let body;
    try {
      body = await readJsonBody(req);
    } catch (bodyError) {
      const statusCode = bodyError.statusCode === 413 ? 413 : 400;
      return res.status(statusCode).json({ error: bodyError.message || "Invalid telemetry payload" });
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return res.status(400).json({ error: "Invalid telemetry payload" });
    }

    if (
      typeof body.node_id !== "string" || !body.node_id.trim() || body.node_id.trim().length > 128 ||
      !body.metrics || typeof body.metrics !== "object" || Array.isArray(body.metrics)
    ) {
      return res.status(400).json({ error: "Missing or invalid telemetry data" });
    }

    // Bound untrusted agent payloads before writing JSONB to the database.
    const metricKeys = Object.keys(body.metrics);
    const metricsJson = JSON.stringify(body.metrics);
    if (metricKeys.length > 64 || Buffer.byteLength(metricsJson, "utf8") > 32 * 1024) {
      return res.status(413).json({ error: "Telemetry metrics payload is too large" });
    }
    if (
      (body.hardware_type != null && (typeof body.hardware_type !== "string" || body.hardware_type.length > 256)) ||
      (body.site_id != null && (typeof body.site_id !== "string" || body.site_id.length > 128)) ||
      (body.facility_type != null && (typeof body.facility_type !== "string" || body.facility_type.length > 128))
    ) {
      return res.status(400).json({ error: "Invalid telemetry metadata" });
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
      // Avoid one credential-table write per heartbeat; update activity at most once per 5 minutes.
      const activityCutoff = new Date(Date.now() - 5 * 60 * 1000).toISOString();
      const { error: activityError } = await supabase
        .from("agent_credentials")
        .update({ last_used_at: new Date().toISOString() })
        .eq("id", credential.id)
        .or(`last_used_at.is.null,last_used_at.lt.${activityCutoff}`);
      if (activityError) {
        console.error("Credential activity timestamp update failed:", activityError.message);
      }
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

    // Only a valid account-linked node token can advance onboarding to connected.
    if (accountId) {
      const connectedAt = data.recorded_at || new Date().toISOString();
      const { data: onboardingRow, error: onboardingReadError } = await supabase
        .from("device_onboarding").select("status, last_seen_at")
        .eq("account_id", accountId).eq("node_id", data.node_id).maybeSingle();

      if (!onboardingReadError) {
        const wasConnected = onboardingRow?.status === "agent_connected";
        const lastSeenMs = onboardingRow?.last_seen_at ? Date.parse(onboardingRow.last_seen_at) : 0;
        const shouldRefreshState = !wasConnected || !Number.isFinite(lastSeenMs) ||
          Date.now() - lastSeenMs >= 60 * 1000;

        if (shouldRefreshState) {
          const update = {
            account_id: accountId,
            node_id: data.node_id,
            status: "agent_connected",
            last_seen_at: connectedAt,
            updated_at: connectedAt
          };
          if (!wasConnected) update.agent_connected_at = connectedAt;
          const { error: stateError } = await supabase.from("device_onboarding")
            .upsert(update, { onConflict: "account_id,node_id" });
          if (stateError) {
            console.error("Onboarding connection state update failed:", stateError.message);
          } else if (!wasConnected) {
            const { error: eventError } = await supabase.from("device_onboarding_events").upsert({
              account_id: accountId,
              node_id: data.node_id,
              event_key: stableEventKey(accountId, data.node_id, "agent_connected"),
              event_type: "agent_connected",
              metadata: { authentication: "valid_node_credential" },
              created_at: connectedAt
            }, { onConflict: "account_id,node_id,event_key", ignoreDuplicates: true });
            if (eventError) console.error("Onboarding connection event failed:", eventError.message);
          }
        }
      } else {
        console.error("Onboarding connection lookup failed:", onboardingReadError.message);
      }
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
