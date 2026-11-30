import { createClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";

function send(res, status, body) {
  return res.status(status).json(body);
}

function getSupabaseClient() {
  const url = process.env.SUPABASE_URL;
  const secretKey = process.env.SUPABASE_SECRET_KEY;
  if (!url || !secretKey) throw new Error("Supabase environment variables are missing");
  return createClient(url, secretKey, {
    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false }
  });
}

function getBearer(req) {
  const match = (req.headers.authorization || "").match(/^Bearer\s+(.+)$/i);
  return match?.[1] || null;
}

function parseBody(body) {
  if (typeof body === "string") {
    try { return JSON.parse(body); } catch { return null; }
  }
  return body && typeof body === "object" && !Array.isArray(body) ? body : null;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  if (req.method !== "GET" && req.method !== "POST") {
    return send(res, 405, { error: "Method Not Allowed" });
  }

  try {
    const token = getBearer(req);
    if (!token) return send(res, 401, { error: "Authentication required" });

    const supabase = getSupabaseClient();
    const { data: authData, error: authError } = await supabase.auth.getUser(token);
    if (authError || !authData.user) return send(res, 401, { error: "Invalid or expired session" });

    const { data: account, error: accountError } = await supabase
      .from("customer_accounts")
      .select("account_id")
      .eq("user_id", authData.user.id)
      .maybeSingle();

    if (accountError) {
      console.error("Onboarding account lookup failed:", accountError.message);
      return send(res, 500, { error: "Unable to resolve customer account" });
    }
    if (!account) return send(res, 403, { error: "Customer account is not provisioned" });

    if (req.method === "GET") {
      const rawNodeId = Array.isArray(req.query?.node_id) ? req.query.node_id[0] : req.query?.node_id;
      let query = supabase.from("device_onboarding").select(
        "node_id, platform, cpu_threads, memory_gb, status, detected_at, credential_created_at, agent_downloaded_at, agent_connected_at, last_seen_at, created_at, updated_at"
      ).eq("account_id", account.account_id).order("updated_at", { ascending: false }).limit(1);

      if (typeof rawNodeId === "string" && rawNodeId.trim()) {
        query = query.eq("node_id", rawNodeId.trim());
      }

      const { data: device, error: deviceError } = await query.maybeSingle();
      if (deviceError) {
        console.error("Onboarding state read failed:", deviceError.message);
        return send(res, 500, { error: "Unable to load device onboarding state" });
      }

      let events = [];
      if (device?.node_id) {
        const { data, error } = await supabase.from("device_onboarding_events")
          .select("event_type, metadata, created_at")
          .eq("account_id", account.account_id)
          .eq("node_id", device.node_id)
          .order("created_at", { ascending: false })
          .limit(50);
        if (error) {
          console.error("Onboarding event read failed:", error.message);
          return send(res, 500, { error: "Unable to load device event history" });
        }
        events = data || [];
      }
      return send(res, 200, { device: device || null, events });
    }

    const body = parseBody(req.body);
    if (!body) return send(res, 400, { error: "Invalid JSON payload" });

    const nodeId = typeof body.node_id === "string" ? body.node_id.trim() : "";
    const action = body.action;
    if (!nodeId || nodeId.length > 128) return send(res, 400, { error: "A valid node_id is required" });
    if (!["device_detected", "credential_created", "agent_downloaded"].includes(action)) {
      return send(res, 400, { error: "Unsupported onboarding action" });
    }

    const eventKey = typeof body.event_key === "string" && /^[0-9a-f-]{36}$/i.test(body.event_key)
      ? body.event_key
      : randomUUID();
    const now = new Date().toISOString();

    const { data: existing, error: existingError } = await supabase.from("device_onboarding")
      .select("status, detected_at, credential_created_at, agent_connected_at")
      .eq("account_id", account.account_id).eq("node_id", nodeId).maybeSingle();
    if (existingError) {
      console.error("Onboarding state lookup failed:", existingError.message);
      return send(res, 500, { error: "Unable to update device onboarding state" });
    }

    const platform = typeof body.platform === "string" && ["Windows", "macOS", "Linux", "Unknown"].includes(body.platform)
      ? body.platform : null;
    const cpuThreads = Number.isInteger(body.cpu_threads) && body.cpu_threads >= 1 && body.cpu_threads <= 512
      ? body.cpu_threads : null;
    const memoryGb = typeof body.memory_gb === "number" && Number.isFinite(body.memory_gb) &&
      body.memory_gb >= 0.25 && body.memory_gb <= 4096 ? body.memory_gb : null;

    if (action === "credential_created") {
      const { data: credential, error: credentialError } = await supabase.from("agent_credentials")
        .select("id").eq("account_id", account.account_id).eq("node_id", nodeId)
        .is("revoked_at", null).maybeSingle();
      if (credentialError || !credential) {
        return send(res, 409, { error: "An active credential for this device must exist before recording this step" });
      }
    }

    const nextStatus = action === "credential_created" ? "credential_created" : (existing?.status || "detected");
    const patch = action === "device_detected"
      ? { platform, cpu_threads: cpuThreads, memory_gb: memoryGb, detected_at: now }
      : action === "credential_created"
        ? { credential_created_at: now }
        : { agent_downloaded_at: now };

    const { error: upsertError } = await supabase.from("device_onboarding").upsert({
      account_id: account.account_id,
      node_id: nodeId,
      status: nextStatus,
      ...patch,
      updated_at: now
    }, { onConflict: "account_id,node_id" });

    if (upsertError) {
      console.error("Onboarding state write failed:", upsertError.message);
      return send(res, 500, { error: "Unable to save device onboarding state" });
    }

    const metadata = action === "device_detected"
      ? { platform, cpu_threads: cpuThreads, memory_gb: memoryGb }
      : { source: "dashboard" };

    const { error: eventError } = await supabase.from("device_onboarding_events").upsert({
      account_id: account.account_id,
      node_id: nodeId,
      event_key: eventKey,
      event_type: action,
      metadata
    }, { onConflict: "account_id,node_id,event_key", ignoreDuplicates: true });

    if (eventError) {
      console.error("Onboarding event write failed:", eventError.message);
      return send(res, 500, { error: "Device state saved, but event history could not be saved" });
    }

    return send(res, 200, { saved: true, node_id: nodeId, action });
  } catch (error) {
    console.error("Device onboarding API failed:", error instanceof Error ? error.message : "Unknown error");
    return send(res, 500, { error: "Device onboarding service is unavailable" });
  }
}
