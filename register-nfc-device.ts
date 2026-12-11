import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

async function sha256(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return json({ error: "POST required" }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) return json({ error: "Function is not configured" }, 500);

  const authHeader = request.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ")) return json({ error: "Authentication required" }, 401);

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const token = authHeader.slice("Bearer ".length);
  const { data: { user }, error: userError } = await admin.auth.getUser(token);
  if (userError || !user) return json({ error: "Invalid authentication" }, 401);

  let body: { name?: string; firmware_version?: string };
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }

  const name = body.name?.trim();
  if (!name) return json({ error: "name is required" }, 400);
  if (name.length > 100) return json({ error: "name is too long" }, 400);

  const deviceToken = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
  const deviceTokenHash = await sha256(deviceToken);

  const { data: device, error } = await admin
    .from("nfc_devices")
    .insert({
      user_id: user.id,
      name,
      device_type: "nfc_reader",
      device_token_hash: deviceTokenHash,
      firmware_version: body.firmware_version?.trim() || null,
    })
    .select("id, name, device_type, active, created_at")
    .single();

  if (error) {
    if (error.code === "23505") return json({ error: "A device with this name already exists" }, 409);
    return json({ error: error.message }, 500);
  }

  return json({
    device,
    device_token: deviceToken,
    warning: "Save this token now. It will not be shown again.",
  }, 201);
});
