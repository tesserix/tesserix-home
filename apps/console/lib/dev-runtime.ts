import "server-only";

// mark8ly's development start / stop, run through mark8ly's own "Development
// start / stop" workflow (mark8ly infra/aws/DEVELOPMENT-RUNTIME.md). The
// console only dispatches it and lists its runs: the stop/start logic and its
// recovery checkpoint stay in one place, in mark8ly.

const WORKFLOW_URL = "https://api.github.com/repos/tesserix/mark8ly/actions/workflows/dev-sleep.yml";

/** The workflow's own `action` input choices. */
export const DEV_RUNTIME_ACTIONS = ["start", "stop", "status"] as const;
export type DevRuntimeAction = (typeof DEV_RUNTIME_ACTIONS)[number];

export function isDevRuntimeAction(value: string): value is DevRuntimeAction {
  return (DEV_RUNTIME_ACTIONS as readonly string[]).includes(value);
}

/** One run of the workflow, as the console shows it. */
export interface DevRuntimeRun {
  /** "start", "stop", "status", or the scheduled shutdown's title. */
  title: string;
  scheduled: boolean;
  status: string;
  conclusion: string | null;
  createdAt: string;
  url: string;
}

/** The token is missing: the console was deployed without it. */
export class DevRuntimeUnavailableError extends Error {
  constructor() {
    super("GITHUB_DEV_RUNTIME_TOKEN is not set");
    this.name = "DevRuntimeUnavailableError";
  }
}

function headers(): Record<string, string> {
  // A fine-grained token limited to tesserix/mark8ly with Actions read and write.
  const token = process.env.GITHUB_DEV_RUNTIME_TOKEN;
  if (!token) throw new DevRuntimeUnavailableError();
  return {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "tesserix-console",
  };
}

/** Ask mark8ly's workflow to start, stop or report on development. */
export async function dispatchDevRuntime(action: DevRuntimeAction, fetchImpl: typeof fetch = fetch): Promise<void> {
  const res = await fetchImpl(`${WORKFLOW_URL}/dispatches`, {
    method: "POST",
    headers: { ...headers(), "content-type": "application/json" },
    // main only: the workflow's `development-runtime` environment admits no other branch.
    body: JSON.stringify({ ref: "main", inputs: { action } }),
    signal: AbortSignal.timeout(10_000),
  });
  // The body can echo request detail; the status is enough to act on.
  if (res.status !== 204) throw new Error(`dispatching ${action} failed: HTTP ${res.status}`);
}

/** The workflow's recent manual and scheduled runs, newest first. */
export async function recentDevRuntimeRuns(fetchImpl: typeof fetch = fetch): Promise<DevRuntimeRun[]> {
  const res = await fetchImpl(`${WORKFLOW_URL}/runs?branch=main&per_page=20`, {
    headers: headers(),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`listing runs failed: HTTP ${res.status}`);
  const body = (await res.json()) as {
    workflow_runs?: { display_title: string; event: string; status: string; conclusion: string | null; created_at: string; html_url: string }[];
  };
  return (body.workflow_runs ?? [])
    // Push and pull-request runs only test the controller; they change nothing.
    .filter((r) => r.event === "workflow_dispatch" || r.event === "schedule")
    .slice(0, 10)
    .map((r) => ({
      title: r.display_title,
      scheduled: r.event === "schedule",
      status: r.status,
      conclusion: r.conclusion,
      createdAt: r.created_at,
      url: r.html_url,
    }));
}
