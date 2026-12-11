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

const togglBase = "https://api.track.toggl.com/api/v9";

class TogglApiError extends Error {
  status: number;
  path: string;
  details: unknown;

  constructor(method: string, path: string, status: number, details: unknown) {
    super(`Toggl ${method} ${path} returned HTTP ${status}`);
    this.name = "TogglApiError";
    this.status = status;
    this.path = path;
    this.details = details;
  }
}

async function togglRequest(path: string, method: string, token: string, body?: unknown) {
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
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!response.ok) throw new TogglApiError(method, path, response.status, data);
  return data as Record<string, unknown>;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "POST required" }, 405);

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json({ error: "Missing authorization" }, 401);

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const togglToken = Deno.env.get("TOGGL_API_TOKEN");
    if (!togglToken) return json({ error: "TOGGL_API_TOKEN is not configured" }, 500);

    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: { user }, error: userError } = await userClient.auth.getUser();
    if (userError || !user) return json({ error: "Invalid Supabase session" }, 401);

    const admin = createClient(supabaseUrl, serviceKey);
    const { workspace_id, category_id, task_id } = await req.json();
    if (!Number.isInteger(workspace_id) || !category_id) {
      return json({ error: "workspace_id and category_id are required" }, 400);
    }

    const { data: category, error: categoryError } = await admin
      .from("nfc_categories")
      .select("*")
      .eq("id", category_id)
      .eq("user_id", user.id)
      .single();
    if (categoryError || !category) return json({ error: "Category not found" }, 404);

    let task: Record<string, unknown> | null = null;
    if (task_id) {
      const { data: taskData, error: taskError } = await admin
        .from("nfc_tasks")
        .select("*")
        .eq("id", task_id)
        .eq("user_id", user.id)
        .single();
      if (taskError || !taskData) return json({ error: "Task not found" }, 404);
      if (taskData.category_id !== category.id) {
        return json({ error: "Task does not belong to category" }, 400);
      }
      task = taskData;
    }

    let projectId = category.toggl_project_id as number | null;
    let createdProject = false;
    if (projectId && category.toggl_workspace_id && Number(category.toggl_workspace_id) !== workspace_id) {
      return json({ error: "This category is already linked to a different Toggl workspace" }, 409);
    }

    if (!projectId) {
      const project = await togglRequest(`/workspaces/${workspace_id}/projects`, "POST", togglToken, {
        name: category.name,
        active: true,
      });
      projectId = Number(project.id);
      createdProject = true;
      await admin.from("nfc_categories").update({
        toggl_workspace_id: workspace_id,
        toggl_project_id: projectId,
      }).eq("id", category.id).eq("user_id", user.id);
    }

    // Toggl task creation is deliberately not used here. Some Toggl workspaces
    // expose task creation in the UI/API differently, and the task endpoint may
    // return 403 even when the project is visible. We represent the local task
    // instance in the time entry description instead. This avoids starting a
    // timer or creating an unwanted Toggl task during synchronisation.
    return json({
      ok: true,
      category: { id: category.id, name: category.name, toggl_project_id: projectId },
      task: task ? { id: task.id, name: task.name, toggl_task_id: null } : null,
      created_project: createdProject,
      created_task: false,
      task_mapping: "local_task_in_time_entry_description",
      message: task
        ? "Category linked to Toggl. The local task name will be used as the time-entry description. No timer was started."
        : "Category linked to Toggl. No timer was started.",
    });
  } catch (error) {
    console.error(error);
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
});
