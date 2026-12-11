import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-setup-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "POST required" }, 405);

  const setupSecret = Deno.env.get("PASSWORD_SETUP_SECRET");
  const targetUserId = Deno.env.get("PASSWORD_SETUP_USER_ID");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const supabaseUrl = Deno.env.get("SUPABASE_URL");

  if (!setupSecret || !targetUserId || !serviceRoleKey || !supabaseUrl) {
    return json({ error: "Function is not configured" }, 500);
  }

  const suppliedSecret = req.headers.get("x-setup-secret") ?? "";
  if (suppliedSecret !== setupSecret) return json({ error: "Unauthorized" }, 401);

  let body: { password?: string };
  try {
    body = await req.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }

  const password = body.password ?? "";
  if (password.length < 10) {
    return json({ error: "Password must be at least 10 characters" }, 400);
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const { error } = await admin.auth.admin.updateUserById(targetUserId, { password });
  if (error) return json({ error: error.message }, 502);

  return json({ ok: true, message: "Password updated. Remove this function and its setup secrets now." });
});
