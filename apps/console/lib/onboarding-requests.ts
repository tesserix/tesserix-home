// Assisted-onboarding requests as platform-api serves them; parsed strictly so a changed
// contract fails loudly instead of rendering blanks.

export const REQUEST_STATUSES = ["requested", "in_progress", "completed"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

export interface RequestRow {
  readonly id: string;
  readonly tenantId: string;
  readonly storeName: string;
  readonly storeSlug: string;
  readonly countryCode: string;
  readonly status: RequestStatus;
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

export interface RequestDetail {
  readonly id: string;
  readonly tenantId: string;
  readonly storeName: string;
  readonly storeSlug: string;
  readonly countryCode: string;
  readonly status: RequestStatus;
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

function status(o: Record<string, unknown>): RequestStatus {
  const v = o.status;
  if (!isRequestStatus(v)) throw new Error("onboarding request: unknown status");
  return v;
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
  return {
    id: str(data, "id"),
    tenantId: str(data, "tenant_id"),
    storeName: str(data, "store_name"),
    storeSlug: str(data, "store_slug"),
    countryCode: str(data, "country_code"),
    status: status(data),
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

export const statusLabel = (s: RequestStatus): string =>
  ({ requested: "Requested", in_progress: "In progress", completed: "Completed" })[s];

/** The status an operator may move a request to next. */
export const nextStatuses = (s: RequestStatus): readonly RequestStatus[] =>
  s === "requested" ? ["in_progress", "completed"] : s === "in_progress" ? ["completed", "requested"] : [];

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
