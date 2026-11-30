import { createClient } from "@supabase/supabase-js";

function send(res, status, body) {
  return res.status(status).json(body);
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Vary", "Authorization");

  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return send(res, 405, { error: "Method Not Allowed" });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const secretKey = process.env.SUPABASE_SECRET_KEY;
  const missingEnvironment = [];
  if (!supabaseUrl) missingEnvironment.push("SUPABASE_URL");
  if (!secretKey) missingEnvironment.push("SUPABASE_SECRET_KEY");

  if (missingEnvironment.length) {
    return send(res, 503, {
      error: "Server-side Supabase configuration is incomplete.",
      checks: [
        {
          id: "server_environment",
          label: "Server Supabase configuration",
          status: "missing",
          detail: `Missing server environment variable(s): ${missingEnvironment.join(", ")}. Values are never returned.`
        },
        {
          id: "database_connection",
          label: "Supabase database connection",
          status: "not_checked",
          detail: "The database check cannot run until server configuration is complete."
        }
      ]
    });
  }

  const authorization = req.headers.authorization || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) return send(res, 401, { error: "Authentication required", checks: [] });

  try {
    const supabase = createClient(supabaseUrl, secretKey, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false }
    });

    const { data: authData, error: authError } = await supabase.auth.getUser(match[1]);
    if (authError || !authData.user) {
      return send(res, 401, { error: "Session is invalid or expired. Sign in again.", checks: [] });
    }

    const user = authData.user;
    const isAdmin = user.app_metadata?.role === "admin";
    const checks = [
      {
        id: "server_environment",
        label: "Server Supabase configuration",
        status: "verified",
        detail: "Required server-only Supabase settings are present. Secret values are not exposed."
      },
      {
        id: "authenticated_session",
        label: "Authenticated session",
        status: "verified",
        detail: isAdmin ? "The backend verified an administrator session." : "The backend verified your signed-in customer session."
      }
    ];

    const { error: databaseError } = await supabase
      .from("customer_accounts")
      .select("account_id")
      .limit(1);

    if (databaseError) {
      checks.push({
        id: "database_connection",
        label: "Supabase database connection",
        status: "error",
        detail: "The server could not complete a read-only database query. Check server configuration and database access."
      });
      return send(res, 200, { role: isAdmin ? "admin" : "client", checks });
    }

    checks.push({
      id: "database_connection",
      label: "Supabase database connection",
      status: "connected",
      detail: "The backend completed a read-only query against the customer account table."
    });

    if (isAdmin) {
      checks.push({
        id: "admin_authorization",
        label: "Admin authorization",
        status: "verified",
        detail: "Administrator access was confirmed from the server-verified app metadata."
      });

      // Platform-wide aggregate checks only: never return tenant IDs, node IDs,
      // token hashes, credential prefixes, or customer telemetry payloads.
      const { count: activeCredentialCount, error: credentialInventoryError } = await supabase
        .from("agent_credentials")
        .select("id", { count: "exact", head: true })
        .is("revoked_at", null);

      checks.push({
        id: "active_node_credentials",
        label: "Active node credentials",
        status: credentialInventoryError ? "error" : activeCredentialCount > 0 ? "ready" : "not_generated",
        detail: credentialInventoryError
          ? "The backend could not verify the active credential inventory."
          : activeCredentialCount > 0
            ? `${activeCredentialCount} active node credential(s) are registered platform-wide. Secret values are never read or exposed.`
            : "No active node credentials are registered yet. This check does not create or rotate credentials."
      });

      const { data: latestAgentUse, error: agentUseError } = await supabase
        .from("agent_credentials")
        .select("last_used_at")
        .is("revoked_at", null)
        .not("last_used_at", "is", null)
        .order("last_used_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (agentUseError) {
        checks.push({
          id: "agent_authentication",
          label: "Agent authentication",
          status: "error",
          detail: "The backend could not verify recent authenticated agent activity."
        });
      } else if (!latestAgentUse?.last_used_at) {
        checks.push({
          id: "agent_authentication",
          label: "Agent authentication",
          status: "not_seen",
          detail: "No active node credential has recorded a successful use yet."
        });
      } else {
        const lastUsedAt = new Date(latestAgentUse.last_used_at).getTime();
        const ageMs = Date.now() - lastUsedAt;
        const status = !Number.isFinite(lastUsedAt) || ageMs < -60_000
          ? "error"
          : ageMs <= 5 * 60_000 ? "live" : "stale";
        checks.push({
          id: "agent_authentication",
          label: "Agent authentication",
          status,
          detail: status === "live"
            ? "An active node credential was successfully used within the last 5 minutes."
            : status === "stale"
              ? "The most recent active credential use is more than 5 minutes old."
              : "The stored agent-authentication timestamp is invalid or unexpectedly in the future."
        });
      }

      const { data: latestPlatformReading, error: platformTelemetryError } = await supabase
        .from("telemetry_readings")
        .select("recorded_at")
        .not("account_id", "is", null)
        .order("recorded_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (platformTelemetryError) {
        checks.push({
          id: "platform_telemetry",
          label: "Platform telemetry ingestion",
          status: "error",
          detail: "The backend could not verify the latest account-linked telemetry timestamp."
        });
      } else if (!latestPlatformReading?.recorded_at) {
        checks.push({
          id: "platform_telemetry",
          label: "Platform telemetry ingestion",
          status: "not_seen",
          detail: "No account-linked telemetry reading has been stored yet."
        });
      } else {
        const recordedAt = new Date(latestPlatformReading.recorded_at).getTime();
        const ageMs = Date.now() - recordedAt;
        const status = !Number.isFinite(recordedAt) || ageMs < -60_000
          ? "error"
          : ageMs <= 60_000 ? "live" : "stale";
        checks.push({
          id: "platform_telemetry",
          label: "Platform telemetry ingestion",
          status,
          detail: status === "live"
            ? "An account-linked telemetry reading was stored within the last 60 seconds."
            : status === "stale"
              ? "The latest account-linked telemetry reading is more than 60 seconds old."
              : "The stored telemetry timestamp is invalid or unexpectedly in the future."
        });
      }

      return send(res, 200, { role: "admin", checks });
    }

    const { data: account, error: accountError } = await supabase
      .from("customer_accounts")
      .select("account_id")
      .eq("user_id", user.id)
      .maybeSingle();

    if (accountError) {
      checks.push({
        id: "customer_account",
        label: "Customer account provisioning",
        status: "error",
        detail: "The backend could not verify the account mapping for this signed-in user."
      });
      return send(res, 200, { role: "client", checks });
    }

    if (!account) {
      checks.push({
        id: "customer_account",
        label: "Customer account provisioning",
        status: "not_provisioned",
        detail: "No customer account is linked to this signed-in user yet."
      });
      return send(res, 200, { role: "client", checks });
    }

    checks.push({
      id: "customer_account",
      label: "Customer account provisioning",
      status: "ready",
      detail: "Your signed-in user is mapped to a customer account."
    });

    const rawNodeId = Array.isArray(req.query?.node_id) ? req.query.node_id[0] : req.query?.node_id;
    const nodeId = typeof rawNodeId === "string" ? rawNodeId.trim() : "";

    if (!nodeId || nodeId.length > 128) {
      checks.push({
        id: "node_credential",
        label: "Node credential",
        status: "not_checked",
        detail: "Enter a valid hardware node ID to check its credential."
      });
      checks.push({
        id: "agent_telemetry",
        label: "Agent telemetry",
        status: "not_checked",
        detail: "A node ID is required before the backend can check its latest telemetry."
      });
      return send(res, 200, { role: "client", checks });
    }

    const { data: credential, error: credentialError } = await supabase
      .from("agent_credentials")
      .select("revoked_at, last_used_at")
      .eq("account_id", account.account_id)
      .eq("node_id", nodeId)
      .maybeSingle();

    if (credentialError) {
      checks.push({
        id: "node_credential",
        label: "Node credential",
        status: "error",
        detail: "The backend could not read credential status for this node."
      });
    } else if (!credential) {
      checks.push({
        id: "node_credential",
        label: "Node credential",
        status: "not_generated",
        detail: "No credential exists for this node. This check does not create or rotate one."
      });
    } else if (credential.revoked_at) {
      checks.push({
        id: "node_credential",
        label: "Node credential",
        status: "revoked",
        detail: "The node credential is revoked and cannot authenticate telemetry."
      });
    } else {
      checks.push({
        id: "node_credential",
        label: "Node credential",
        status: "ready",
        detail: "An active credential exists for this node. The secret token is never returned."
      });
    }

    const { data: latestReading, error: telemetryError } = await supabase
      .from("telemetry_readings")
      .select("recorded_at")
      .eq("account_id", account.account_id)
      .eq("node_id", nodeId)
      .order("recorded_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (telemetryError) {
      checks.push({
        id: "agent_telemetry",
        label: "Agent telemetry",
        status: "error",
        detail: "The backend could not read the latest telemetry timestamp for this node."
      });
    } else if (!latestReading?.recorded_at) {
      checks.push({
        id: "agent_telemetry",
        label: "Agent telemetry",
        status: "not_seen",
        detail: "No telemetry has been stored for this account and node. Start the agent after a credential is configured."
      });
    } else {
      const recordedAt = new Date(latestReading.recorded_at).getTime();
      const ageMs = Date.now() - recordedAt;
      const status = !Number.isFinite(recordedAt) || ageMs < -60_000
        ? "error"
        : ageMs <= 60_000 ? "live" : "stale";
      checks.push({
        id: "agent_telemetry",
        label: "Agent telemetry",
        status,
        detail: status === "live"
          ? `A telemetry reading for this node was stored ${Math.max(0, Math.round(ageMs / 1000))} seconds ago.`
          : status === "stale"
            ? `The latest stored reading is ${Math.round(ageMs / 60_000)} minutes old. The agent may be stopped or unable to reach the API.`
            : "The stored telemetry timestamp is invalid or unexpectedly in the future."
      });
    }

    return send(res, 200, { role: "client", checks });
  } catch (error) {
    console.error("Integration status check failed:", error instanceof Error ? error.message : "Unknown error");
    return send(res, 500, {
      error: "Integration status could not be checked. Try again later.",
      checks: []
    });
  }
}
