import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const togglBase = "https://api.track.toggl.com/api/v9";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { ...corsHeaders, "Content-Type": "application/json" },
});

async function togglGet(path: string, token: string) {
  const response = await fetch(`${togglBase}${path}`, {
    headers: {
      Authorization: `Basic ${btoa(`${token}:api_token`)}`,
      "Content-Type": "application/json",
    },
  });
  const text = await response.text();
  let data: unknown;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!response.ok) {
    throw new Error(`Toggl GET ${path} returned HTTP ${response.status}: ${JSON.stringify(data)}`);
  }
  return data as Record<string, unknown>;
}

function durationFromToggl(entry: Record<string, unknown>): number | null {
  const raw = Number(entry.duration);
  if (Number.isFinite(raw) && raw >= 0) return Math.round(raw);
  const start = Date.parse(String(entry.start ?? ""));
  if (!Number.isFinite(start)) return null;
  return Math.max(0, Math.floor((Date.now() - start) / 1000));
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return json({ error: "POST required" }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const togglToken = Deno.env.get("TOGGL_API_TOKEN");
  if (!supabaseUrl || !anonKey || !serviceRoleKey || !togglToken) {
    return json({ error: "Function is not configured" }, 500);
  }

  const authHeader = request.headers.get("Authorization");
  if (!authHeader) return json({ error: "Authorization required" }, 401);

  try {
    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: { user }, error: userError } = await userClient.auth.getUser();
    if (userError || !user) return json({ error: "Invalid session" }, 401);

    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    let body: { session_id?: string; task_id?: string; limit?: number } = {};
    try { body = await request.json(); } catch { /* empty body is valid */ }

    // Safe defaults: one session unless the caller explicitly asks for a task.
    // A task request is still limited to that task's sessions only.
    const requestedLimit = Number(body.limit);
    const limit = body.task_id
      ? Math.min(Math.max(requestedLimit || 25, 1), 25)
      : 1;

    let query = admin
      .from("nfc_timer_sessions")
      .select("id, task_id, toggl_workspace_id, toggl_time_entry_id, status")
      .eq("user_id", user.id)
      .not("toggl_time_entry_id", "is", null)
      .order("created_at", { ascending: false })
      .limit(limit);
    if (body.session_id) query = query.eq("id", body.session_id);
    if (body.task_id) query = query.eq("task_id", body.task_id);

    const { data: sessions, error: sessionError } = await query;
    if (sessionError) return json({ error: sessionError.message }, 500);

    const results: Array<Record<string, unknown>> = [];
    let quotaError: string | null = null;
    for (const session of sessions ?? []) {
      const syncedAt = new Date().toISOString();
      try {
        const entry = await togglGet(`/me/time_entries/${session.toggl_time_entry_id}`, togglToken);
        const duration = durationFromToggl(entry);
        const start = typeof entry.start === "string" ? entry.start : null;
        const stop = typeof entry.stop === "string" ? entry.stop : null;
        const update = {
          status: stop ? "completed" : "running",
          stopped_at: stop,
          toggl_started_at: start,
          toggl_stopped_at: stop,
          toggl_duration_seconds: duration,
          toggl_last_synced_at: syncedAt,
          toggl_sync_error: null,
          last_error: null,
          updated_at: syncedAt,
        };
        const { error: updateError } = await admin
          .from("nfc_timer_sessions")
          .update(update)
          .eq("id", session.id)
          .eq("user_id", user.id);
        if (updateError) throw updateError;
        results.push({ session_id: session.id, ok: true, ...update });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await admin.from("nfc_timer_sessions")
          .update({ toggl_last_synced_at: syncedAt, toggl_sync_error: message })
          .eq("id", session.id)
          .eq("user_id", user.id);
        results.push({ session_id: session.id, ok: false, error: message });
        if (message.includes("HTTP 402") || message.includes("HTTP 429")) {
          quotaError = message;
          break;
        }
      }
    }

    return json({
      ok: !quotaError,
      synced: results.filter(r => r.ok).length,
      attempted: results.length,
      stopped_due_to_quota: Boolean(quotaError),
      error: quotaError,
      results,
    }, quotaError ? 429 : 200);
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
