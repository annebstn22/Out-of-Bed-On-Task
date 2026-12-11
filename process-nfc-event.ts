import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-device-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const togglBase = "https://api.track.toggl.com/api/v9";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function normaliseUid(value: string): string {
  return value.replace(/[^0-9a-f]/gi, "").toUpperCase();
}

class TogglApiError extends Error {
  status: number;
  path: string;
  details: unknown;

  constructor(method: string, path: string, status: number, details: unknown) {
    super(`Toggl ${method} ${path} returned HTTP ${status}`);
    this.status = status;
    this.path = path;
    this.details = details;
  }
}

async function togglRequest(
  path: string,
  method: string,
  token: string,
  body?: unknown,
) {
  const response = await fetch(`${togglBase}${path}`, {
    method,
    headers: {
      Authorization: `Basic ${btoa(`${token}:api_token`)}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const text = await response.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }

  if (!response.ok) {
    throw new TogglApiError(method, path, response.status, data);
  }
  return data as Record<string, unknown>;
}

function errorResponse(error: unknown) {
  if (error instanceof TogglApiError) {
    return json({
      error: error.message,
      toggl_status: error.status,
      toggl_path: error.path,
      toggl_response: error.details,
    }, error.status >= 400 && error.status < 600 ? error.status : 502);
  }
  return json({ error: error instanceof Error ? error.message : String(error) }, 502);
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (request.method !== "POST") return json({ error: "POST required" }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const togglToken = Deno.env.get("TOGGL_API_TOKEN");
  if (!supabaseUrl || !serviceRoleKey || !togglToken) {
    return json({ error: "Function is not configured" }, 500);
  }

  try {
    const deviceToken = request.headers.get("x-device-token");
    if (!deviceToken) return json({ error: "Device token required" }, 401);

    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const tokenHash = await sha256(deviceToken);
    const { data: device, error: deviceError } = await admin
      .from("nfc_devices")
      .select("id, user_id, name, active")
      .eq("device_token_hash", tokenHash)
      .eq("device_type", "nfc_reader")
      .maybeSingle();

    if (deviceError || !device || !device.active) {
      return json({ error: "Unknown or inactive device" }, 401);
    }

    let body: { event_id?: string; tag_uid?: string; occurred_at?: string };
    try {
      body = await request.json();
    } catch {
      return json({ error: "Invalid JSON" }, 400);
    }

    const eventId = body.event_id?.trim();
    const uid = body.tag_uid ? normaliseUid(body.tag_uid) : "";
    if (!eventId || eventId.length > 100) {
      return json({ error: "Valid event_id required" }, 400);
    }
    if (!uid || uid.length < 6 || uid.length > 32) {
      return json({ error: "Valid tag_uid required" }, 400);
    }

    const uidHash = await sha256(uid);
    const occurredAt = body.occurred_at && !Number.isNaN(Date.parse(body.occurred_at))
      ? body.occurred_at
      : new Date().toISOString();

    const { data: existing } = await admin
      .from("nfc_scan_events")
      .select("id, processing_status, result")
      .eq("device_id", device.id)
      .eq("event_id", eventId)
      .maybeSingle();

    if (existing) return json({ duplicate: true, event: existing }, 200);

    const { error: insertEventError } = await admin.from("nfc_scan_events").insert({
      user_id: device.user_id,
      device_id: device.id,
      event_id: eventId,
      uid_hash: uidHash,
      occurred_at: occurredAt,
      processing_status: "received",
    });

    if (insertEventError) {
      if (insertEventError.code === "23505") return json({ duplicate: true }, 200);
      return json({ error: insertEventError.message }, 500);
    }

    await admin
      .from("nfc_devices")
      .update({ last_seen_at: new Date().toISOString() })
      .eq("id", device.id);

    // If the signed-in interface is waiting to register a tag, consume the
    // oldest unexpired registration request instead of starting/stopping a task.
    const { data: scanRequest } = await admin
      .from("nfc_scan_requests")
      .select("id, user_id, status, expires_at")
      .eq("device_id", device.id)
      .eq("user_id", device.user_id)
      .eq("purpose", "register_tag")
      .eq("status", "waiting")
      .gt("expires_at", new Date().toISOString())
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();

    if (scanRequest) {
      const detectedAt = new Date().toISOString();
      const { error: requestError } = await admin
        .from("nfc_scan_requests")
        .update({
          status: "detected",
          detected_uid: uid,
          detected_uid_hash: uidHash,
          detected_at: detectedAt,
        })
        .eq("id", scanRequest.id)
        .eq("status", "waiting");

      if (requestError) {
        return json({ error: requestError.message }, 500);
      }

      const result = {
        state: "registration_scan_detected",
        scan_request_id: scanRequest.id,
        detected_at: detectedAt,
      };
      await admin.from("nfc_scan_events").update({
        processing_status: "processed",
        result,
      }).eq("device_id", device.id).eq("event_id", eventId);
      return json({ ok: true, ...result }, 200);
    }

    const { data: tag } = await admin
      .from("nfc_tags")
      .select("id, display_label, colour, shape")
      .eq("user_id", device.user_id)
      .eq("uid_hash", uidHash)
      .eq("active", true)
      .maybeSingle();

    if (!tag) {
      const result = { state: "unknown_tag", uid_hash: uidHash };
      await admin.from("nfc_scan_events").update({
        processing_status: "processed",
        result,
      }).eq("device_id", device.id).eq("event_id", eventId);
      return json({ ok: true, ...result }, 200);
    }

    const { data: assignment } = await admin
      .from("nfc_tag_assignments")
      .select("id, task_id, nfc_tasks(id, name, status, category_id, nfc_categories(id, name, toggl_workspace_id, toggl_project_id))")
      .eq("user_id", device.user_id)
      .eq("tag_id", tag.id)
      .is("unassigned_at", null)
      .maybeSingle();

    if (!assignment) {
      const result = { state: "unassigned_tag", tag };
      await admin.from("nfc_scan_events").update({
        processing_status: "processed",
        result,
      }).eq("device_id", device.id).eq("event_id", eventId);
      return json({ ok: true, ...result }, 200);
    }

    const task = Array.isArray(assignment.nfc_tasks)
      ? assignment.nfc_tasks[0]
      : assignment.nfc_tasks;
    const category = task && (Array.isArray(task.nfc_categories)
      ? task.nfc_categories[0]
      : task.nfc_categories);

    if (!task || !category) {
      return json({ error: "Assigned task or category could not be loaded" }, 500);
    }

    // A tap on the tag with its own running session stops that session.
    const { data: runningSession } = await admin
      .from("nfc_timer_sessions")
      .select("id, task_id, tag_id, toggl_workspace_id, toggl_time_entry_id, status")
      .eq("user_id", device.user_id)
      .in("status", ["pending_start", "running", "pending_stop"])
      .maybeSingle();

    let result: Record<string, unknown>;

    if (runningSession) {
      if (runningSession.tag_id !== tag.id) {
        result = {
          state: "different_task_running",
          message: "A different NFC task is already running. Tap its tag to stop it first.",
          running_session_id: runningSession.id,
        };
      } else if (!runningSession.toggl_time_entry_id) {
        result = {
          state: "session_pending",
          message: "This session is still being processed. Try again shortly.",
          session_id: runningSession.id,
        };
      } else {
        await admin.from("nfc_timer_sessions").update({ status: "pending_stop" })
          .eq("id", runningSession.id);

        const stopped = await togglRequest(
          `/workspaces/${runningSession.toggl_workspace_id}/time_entries/${runningSession.toggl_time_entry_id}/stop`,
          "PATCH",
          togglToken,
        );

        const stoppedAt = new Date().toISOString();
        await admin.from("nfc_timer_sessions").update({
          status: "completed",
          stopped_at: stoppedAt,
          updated_at: stoppedAt,
          last_error: null,
        }).eq("id", runningSession.id);

        // Stopping a work session does not complete the task. The task remains
        // in progress until the user explicitly clicks Done in the interface.
        await admin.from("nfc_tasks").update({
          status: "in_progress",
          updated_at: stoppedAt,
        }).eq("id", runningSession.task_id)
          .eq("user_id", device.user_id)
          .in("status", ["planned", "in_progress"]);

        result = {
          state: "stopped",
          session_id: runningSession.id,
          task_id: runningSession.task_id,
          toggl_time_entry_id: runningSession.toggl_time_entry_id,
          toggl: stopped,
        };
      }
    } else if (task.status === "completed" || task.status === "cancelled" || task.status === "archived") {
      result = {
        state: "task_not_startable",
        message: `This task is ${task.status}. Create or assign a new task instance before starting it.`,
        task_id: task.id,
      };
    } else if (!category.toggl_workspace_id || !category.toggl_project_id) {
      result = {
        state: "not_synced",
        message: "The task category is not linked to Toggl yet.",
        category_id: category.id,
      };
    } else {
      const startedAt = new Date().toISOString();
      const { data: session, error: sessionError } = await admin
        .from("nfc_timer_sessions")
        .insert({
          user_id: device.user_id,
          task_id: task.id,
          tag_id: tag.id,
          device_id: device.id,
          status: "pending_start",
          started_at: startedAt,
          toggl_workspace_id: category.toggl_workspace_id,
        })
        .select("id")
        .single();

      if (sessionError || !session) {
        result = {
          state: "start_conflict",
          message: sessionError?.message || "Could not create a timer session.",
        };
      } else {
        try {
          const started = await togglRequest(
            `/workspaces/${category.toggl_workspace_id}/time_entries`,
            "POST",
            togglToken,
            {
              workspace_id: category.toggl_workspace_id,
              project_id: category.toggl_project_id,
              description: task.name,
              created_with: "nfc-toggl-supabase",
              start: startedAt,
              duration: -1,
            },
          );

          const togglTimeEntryId = Number(started.id);
          await admin.from("nfc_timer_sessions").update({
            status: "running",
            toggl_time_entry_id: togglTimeEntryId,
            updated_at: new Date().toISOString(),
          }).eq("id", session.id);

          await admin.from("nfc_tasks").update({
            status: "in_progress",
            started_at: startedAt,
            updated_at: new Date().toISOString(),
          }).eq("id", task.id).eq("user_id", device.user_id);

          result = {
            state: "started",
            session_id: session.id,
            task_id: task.id,
            toggl_time_entry_id: togglTimeEntryId,
            toggl: started,
          };
        } catch (error) {
          await admin.from("nfc_timer_sessions").update({
            status: "failed",
            last_error: error instanceof Error ? error.message : String(error),
            updated_at: new Date().toISOString(),
          }).eq("id", session.id);
          throw error;
        }
      }
    }

    await admin.from("nfc_scan_events").update({
      processing_status: "processed",
      result,
    }).eq("device_id", device.id).eq("event_id", eventId);

    return json({
      ok: true,
      tag,
      assignment,
      ...result,
    }, 200);
  } catch (error) {
    console.error(error);
    return errorResponse(error);
  }
});