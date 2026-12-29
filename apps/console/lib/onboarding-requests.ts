// Assisted-onboarding requests as platform-api serves them; parsed strictly so a changed
// contract fails loudly instead of rendering blanks.

export const REQUEST_STATUSES = ["requested", "in_progress", "ready_for_review", "changes_requested", "completed"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];
/** A seller-driven AI setup run's states; staff only watch these, they never move them. */
export const AI_STATUSES = ["reading", "ready_to_check", "creating", "failed", "abandoned"] as const;
export type AIStatus = (typeof AI_STATUSES)[number];
export type RowStatus = RequestStatus | AIStatus;

/** What one AI setup run's gateway calls cost; USD is an estimate at the model's list price. */
export interface AIUsage {
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly usd: number;
}

export interface AIUsageTotals extends AIUsage {
  readonly days: number;
  readonly runs: number;
  readonly stores: number;
}

export interface RequestRow {
  readonly id: string;
  readonly tenantId: string;
  readonly storeName: string;
  readonly storeSlug: string;
  readonly countryCode: string;
  readonly status: RowStatus;
  readonly kind: "ai" | "staff";
  readonly aiUsage: AIUsage | null;
  readonly assignee: string;
  readonly uploadedFiles: number;
  readonly slackNotified: boolean;
  readonly requestedAt: string | null;
}

export interface RequestFile {
  readonly id: string;
  readonly relativePath: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly uploaded: boolean;
}

/** One owner note asking for changes after a review. */
export interface ChangeRequest {
  readonly note: string;
  readonly at: string;
}

export interface RequestDetail {
  readonly id: string;
  readonly tenantId: string;
  readonly storeName: string;
  readonly storeSlug: string;
  readonly countryCode: string;
  readonly status: RowStatus;
  readonly kind: "ai" | "staff";
  readonly aiUsage: AIUsage | null;
  /** AI setup runs the store has left; null when the platform did not say. */
  readonly aiRunsLeft: number | null;
  readonly merchantNote: string;
  readonly staffNote: string;
  readonly assignee: string;
  readonly templateVersion: string;
  readonly requestedAt: string | null;
  readonly consentAt: string | null;
  readonly completedAt: string | null;
  readonly accessRevoked: boolean;
  readonly filesArchived: boolean;
  readonly filesDeleted: boolean;
  readonly slackNotified: boolean;
  readonly files: readonly RequestFile[];
  readonly reviewRequestedAt: string | null;
  readonly autoApproveAt: string | null;
  readonly changeRequests: readonly ChangeRequest[];
  readonly changeRoundsUsed: number;
  readonly changeRoundsAllowed: number;
}

export interface RequestPage {
  readonly rows: readonly RequestRow[];
  readonly total: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function str(o: Record<string, unknown>, k: string): string {
  const v = o[k];
  if (typeof v !== "string") throw new Error(`onboarding request: ${k} is not a string`);
  return v;
}
const optStr = (o: Record<string, unknown>, k: string): string | null =>
  typeof o[k] === "string" ? (o[k] as string) : null;
const bool = (o: Record<string, unknown>, k: string): boolean => o[k] === true;

export function isRequestStatus(v: unknown): v is RequestStatus {
  return typeof v === "string" && (REQUEST_STATUSES as readonly string[]).includes(v);
}

function status(o: Record<string, unknown>): RowStatus {
  const v = o.status;
  if (!isRequestStatus(v) && !(AI_STATUSES as readonly unknown[]).includes(v)) throw new Error("onboarding request: unknown status");
  return v as RowStatus;
}

function num(o: Record<string, unknown>, k: string): number {
  const v = o[k];
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`onboarding request: ${k} is not a number`);
  return v;
}

const usageOf = (o: Record<string, unknown>): AIUsage => ({
  calls: num(o, "calls"), inputTokens: num(o, "input_tokens"), outputTokens: num(o, "output_tokens"), usd: num(o, "usd"),
});

/** Absent for staff requests and for runs from before cost tracking; malformed is refused, not blanked. */
function aiUsage(o: Record<string, unknown>): AIUsage | null {
  if (o.ai_usage === undefined || o.ai_usage === null) return null;
  if (!isRecord(o.ai_usage)) throw new Error("onboarding request: malformed ai_usage");
  return usageOf(o.ai_usage);
}

const kindOf = (o: Record<string, unknown>): "ai" | "staff" => (o.kind === "ai" ? "ai" : "staff");

export function parseAIUsageTotals(data: unknown): AIUsageTotals {
  if (!isRecord(data)) throw new Error("ai usage: malformed totals");
  return { days: num(data, "days"), runs: num(data, "runs"), stores: num(data, "stores"), ...usageOf(data) };
}

/** Under one cent keeps two significant digits, so a $0.004 run does not read as free. */
export function formatUSD(usd: number): string {
  if (usd > 0 && usd < 0.01) return "$" + usd.toPrecision(2);
  return "$" + usd.toFixed(2);
}

export function parseRequestPage(data: unknown): RequestPage {
  if (!isRecord(data) || !Array.isArray(data.rows)) throw new Error("onboarding requests: malformed page");
  const rows = data.rows.map((r): RequestRow => {
    if (!isRecord(r)) throw new Error("onboarding requests: malformed row");
    return {
      id: str(r, "id"),
      tenantId: str(r, "tenant_id"),
      storeName: str(r, "store_name"),
      storeSlug: str(r, "store_slug"),
      countryCode: str(r, "country_code"),
      status: status(r),
      kind: kindOf(r),
      aiUsage: aiUsage(r),
      assignee: optStr(r, "assignee") ?? "",
      uploadedFiles: typeof r.uploaded_files === "number" ? r.uploaded_files : 0,
      slackNotified: bool(r, "slack_notified"),
      requestedAt: optStr(r, "requested_at"),
    };
  });
  const total = isRecord(data.pagination) && typeof data.pagination.total === "number" ? data.pagination.total : rows.length;
  return { rows, total };
}

export function parseRequestDetail(data: unknown): RequestDetail {
  if (!isRecord(data)) throw new Error("onboarding request: malformed detail");
  const files = Array.isArray(data.files) ? data.files : [];
  const changes = Array.isArray(data.change_requests) ? data.change_requests : [];
  return {
    id: str(data, "id"),
    tenantId: str(data, "tenant_id"),
    storeName: str(data, "store_name"),
    storeSlug: str(data, "store_slug"),
    countryCode: str(data, "country_code"),
    status: status(data),
    kind: kindOf(data),
    aiUsage: aiUsage(data),
    aiRunsLeft: typeof data.ai_runs_left === "number" ? data.ai_runs_left : null,
    merchantNote: optStr(data, "merchant_note") ?? "",
    staffNote: optStr(data, "staff_note") ?? "",
    assignee: optStr(data, "assignee") ?? "",
    templateVersion: optStr(data, "template_version") ?? "",
    requestedAt: optStr(data, "requested_at"),
    consentAt: optStr(data, "consent_at"),
    completedAt: optStr(data, "completed_at"),
    accessRevoked: bool(data, "access_revoked"),
    filesArchived: bool(data, "files_archived"),
    filesDeleted: bool(data, "files_deleted"),
    slackNotified: bool(data, "slack_notified"),
    files: files.map((f): RequestFile => {
      if (!isRecord(f)) throw new Error("onboarding request: malformed file");
      return {
        id: str(f, "id"),
        relativePath: str(f, "relative_path"),
        contentType: str(f, "content_type"),
        sizeBytes: typeof f.size_bytes === "number" ? f.size_bytes : 0,
        uploaded: bool(f, "uploaded"),
      };
    }),
    reviewRequestedAt: optStr(data, "review_requested_at"),
    autoApproveAt: optStr(data, "auto_approve_at"),
    changeRequests: changes.map((c): ChangeRequest => {
      if (!isRecord(c)) throw new Error("onboarding request: malformed change request");
      return { note: str(c, "note"), at: str(c, "at") };
    }),
    changeRoundsUsed: typeof data.change_rounds_used === "number" ? data.change_rounds_used : changes.length,
    changeRoundsAllowed: typeof data.change_rounds_allowed === "number" ? data.change_rounds_allowed : 2,
  };
}

export interface DownloadLink {
  readonly url: string;
  readonly expiresAt: string;
}

/** Only https links are ever handed to the browser. */
export function parseDownloadLink(data: unknown): DownloadLink {
  if (!isRecord(data)) throw new Error("onboarding download: malformed link");
  const url = str(data, "url");
  if (!url.startsWith("https://")) throw new Error("onboarding download: link is not https");
  return { url, expiresAt: str(data, "expires_at") };
}

export const statusLabel = (s: RowStatus): string =>
  ({
    reading: "AI: reading files",
    ready_to_check: "AI: seller checking",
    creating: "AI: creating store",
    failed: "AI: failed",
    abandoned: "AI: abandoned",
    requested: "Requested",
    in_progress: "In progress",
    ready_for_review: "Ready for review",
    changes_requested: "Changes requested",
    completed: "Completed",
  })[s];

const NEXT: Record<RequestStatus, readonly RequestStatus[]> = {
  requested: ["in_progress", "ready_for_review"],
  in_progress: ["ready_for_review", "requested"],
  changes_requested: ["ready_for_review", "in_progress"],
  ready_for_review: [],
  completed: [],
};

/** The statuses an operator may move a request to next. Only the owner (or the 7-day auto-approve) completes one. */
export const nextStatuses = (s: RowStatus): readonly RequestStatus[] => (isRequestStatus(s) ? NEXT[s] : []);

export type QueueEnvironment = "production" | "development";

export function queueEnvironment(value: unknown): QueueEnvironment {
  if (value === undefined || value === "production") return "production";
  if (value === "development") return value;
  throw new Error("Unknown onboarding queue");
}

export function queueApi(environment: QueueEnvironment): string {
  if (environment === "development") return "/v1/development/onboarding-requests";
  if (environment === "production") return "/v1/onboarding-requests";
  throw new Error("An explicit queue is required");
}

export function queuePath(environment: QueueEnvironment, id?: string, status?: RequestStatus): string {
  const query = new URLSearchParams();
  if (environment === "development") query.set("environment", environment);
  if (status) query.set("status", status);
  return `/mark8ly/onboarding-assistance${id ? "/" + encodeURIComponent(id) : ""}${query.size ? "?" + query : ""}`;
}

/** Fixed locale and zone so server and browser render the same text (avoids hydration mismatch). */
export function formatWhen(value: string | null): string {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(d) + " UTC";
}
