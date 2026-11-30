import { createClient } from "@supabase/supabase-js";

function getSupabaseClient() {
  const url = process.env.SUPABASE_URL;
  const secretKey = process.env.SUPABASE_SECRET_KEY;
  if (!url || !secretKey) throw new Error("Supabase environment variables are missing");
  return createClient(url, secretKey, {
    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false }
  });
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  if (req.method !== "POST") return res.status(405).json({ error: "Method Not Allowed" });

  try {
    const authorization = req.headers.authorization || "";
    const match = authorization.match(/^Bearer\\s+(.+)$/i);
    if (!match) return res.status(401).json({ error: "Authentication required" });

    const supabase = getSupabaseClient();
    const { data: authData, error: authError } = await supabase.auth.getUser(match[1]);
    if (authError || !authData.user) {
      return res.status(401).json({ error: "Invalid or expired session" });
    }

    let body = req.body;
    if (typeof body === "string") {
      try { body = JSON.parse(body); }
      catch { return res.status(400).json({ error: "Invalid JSON payload" }); }
    }
    const nodeId = typeof body?.node_id === "string" ? body.node_id.trim() : "";
    if (!nodeId || nodeId.length > 128 || /[\\x00-\\x1f]/.test(nodeId)) {
      return res.status(400).json({ error: "A valid node_id is required" });
    }

    const { data: account, error: accountError } = await supabase
      .from("customer_accounts")
      .select("account_id")
      .eq("user_id", authData.user.id)
      .maybeSingle();

    if (accountError) {
      console.error("Agent revoke account lookup failed:", accountError.message);
      return res.status(500).json({ error: "Unable to resolve customer account" });
    }
    if (!account) return res.status(403).json({ error: "Customer account is not provisioned" });

    const { data: revoked, error: revokeError } = await supabase
      .from("agent_credentials")
      .update({ revoked_at: new Date().toISOString() })
      .eq("account_id", account.account_id)
      .eq("node_id", nodeId)
      .is("revoked_at", null)
      .select("id")
      .maybeSingle();

    if (revokeError) {
      console.error("Agent credential revocation failed:", revokeError.message);
      return res.status(500).json({ error: "Unable to revoke device credential" });
    }
    if (!revoked) return res.status(404).json({ error: "No active credential found for this node" });

    return res.status(200).json({ revoked: true, node_id: nodeId });
  } catch (error) {
    console.error("Agent credential revoke API error:", error.message);
    return res.status(500).json({ error: "Unable to revoke device credential" });
  }
}
