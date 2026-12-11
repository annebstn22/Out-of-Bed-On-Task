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

function basicAuth(token: string): string {
  return `Basic ${btoa(`${token}:api_token`)}`;
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (request.method !== "POST") return json({ error: "POST required" }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const togglToken = Deno.env.get("TOGGL_API_TOKEN");
  if (!supabaseUrl || !anonKey || !togglToken) {
    return json({ error: "Function is not configured" }, 500);
  }

  const authorization = request.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) {
    return json({ error: "Authorization required" }, 401);
  }

  const userClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: { user }, error: userError } = await userClient.auth.getUser();
  if (userError || !user) return json({ error: "Invalid Supabase session" }, 401);

  const response = await fetch("https://api.track.toggl.com/api/v9/me", {
    headers: {
      Authorization: basicAuth(togglToken),
      Accept: "application/json",
    },
  });

  const text = await response.text();
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text.slice(0, 500) };
  }

  if (!response.ok) {
    return json({
      error: "Toggl connection failed",
      toggl_status: response.status,
      details: data,
    }, 502);
  }

  return json({
    ok: true,
    user_id: user.id,
    toggl_user: {
      id: data.id,
      email: data.email,
      fullname: data.fullname,
      default_workspace_id: data.default_wid ?? null,
    },
    message: "Toggl connection succeeded. No timer was started and no Toggl data was changed.",
  });
});
