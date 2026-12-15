/**
 * mark8ly's delivery health, as the console reads it: background jobs (the
 * outbox) and sent emails.
 *
 * The wire contract is platform-api's `delivery` module, which forwards
 * mark8ly's `/admin/outbox` and `/admin/email-sends` rows as mark8ly sends
 * them inside `{items, pagination}`.
 *
 * # NO IMPORTS, DELIBERATELY
 *
 * The view is `"use client"` and narrows a caught failure STRUCTURALLY, so
 * nothing here can drag `lib/platform-api.ts` -> `pg` into the browser bundle.
 * Same rule, same reason as `lib/email-templates.ts`.
 *
 * # Recipient addresses
 *
 * `EmailSendRow.recipient` is personal data. Nothing in this module logs a
 * row; parse failures name a field path, never a value.
 */

/** mark8ly's own words, kept as text: a status this console has not heard of
 *  must still render, not fail the page. */
export interface JobRow {
  id: string;
  tenant_id: string;
  aggregate: string;
  aggregate_id: string;
  event_type: string;
  status: string;
  created_at: string;
  age_seconds?: number;
  published_at?: string;
  error?: string;
  dead_lettered_at?: string;
  dead_letter_reason?: string;
}

export interface EmailSendRow {
  id: string;
  tenant_id: string | null;
  store_id: string | null;
  recipient: string;
  kind: string;
  status: string;
  created_at: string;
  sent_at?: string;
  event_at?: string;
  age_seconds?: number;
  error?: string;
}

export interface Pagination {
  page: number;
  limit: number;
  total: number;
}

export interface DeliveryPage<T> {
  items: T[];
  pagination: Pagination;
}

/** One id's outcome in a bulk retry. */
export interface RequeueResult {
  id: string;
  ok: boolean;
  error?: string;
}

class ShapeError extends Error {}

function obj(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ShapeError(`delivery: ${path} is not an object`);
  }
  return value as Record<string, unknown>;
}

function str(value: unknown, path: string): string {
  if (typeof value !== "string") throw new ShapeError(`delivery: ${path} is not a string`);
  return value;
}

function num(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ShapeError(`delivery: ${path} is not a number`);
  }
  return value;
}

function nullableStr(value: unknown, path: string): string | null {
  return value === null || value === undefined ? null : str(value, path);
}

/** Copies the optional fields that are present and well-typed; absent stays absent. */
function optionals<T extends object>(
  raw: Record<string, unknown>,
  target: T,
  strings: readonly string[],
  numbers: readonly string[],
): T {
  const out = target as Record<string, unknown>;
  for (const key of strings) if (typeof raw[key] === "string") out[key] = raw[key];
  for (const key of numbers) if (typeof raw[key] === "number") out[key] = raw[key];
  return target;
}

function parseJob(value: unknown, path: string): JobRow {
  const raw = obj(value, path);
  return optionals(
    raw,
    {
      id: str(raw.id, `${path}.id`),
      tenant_id: str(raw.tenant_id, `${path}.tenant_id`),
      aggregate: str(raw.aggregate, `${path}.aggregate`),
      aggregate_id: str(raw.aggregate_id, `${path}.aggregate_id`),
      event_type: str(raw.event_type, `${path}.event_type`),
      status: str(raw.status, `${path}.status`),
      created_at: str(raw.created_at, `${path}.created_at`),
    },
    ["published_at", "error", "dead_lettered_at", "dead_letter_reason"],
    ["age_seconds"],
  );
}

function parseSend(value: unknown, path: string): EmailSendRow {
  const raw = obj(value, path);
  return optionals(
    raw,
    {
      id: str(raw.id, `${path}.id`),
      tenant_id: nullableStr(raw.tenant_id, `${path}.tenant_id`),
      store_id: nullableStr(raw.store_id, `${path}.store_id`),
      recipient: str(raw.recipient, `${path}.recipient`),
      kind: str(raw.kind, `${path}.kind`),
      status: str(raw.status, `${path}.status`),
      created_at: str(raw.created_at, `${path}.created_at`),
    },
    ["sent_at", "event_at", "error"],
    ["age_seconds"],
  );
}

function parsePage<T>(
  value: unknown,
  row: (item: unknown, path: string) => T,
): DeliveryPage<T> {
  const data = obj(value, "response");
  if (!Array.isArray(data.items)) throw new ShapeError("delivery: items is not an array");
  const pagination = obj(data.pagination, "pagination");
  return {
    items: data.items.map((item, index) => row(item, `items[${index}]`)),
    pagination: {
      page: num(pagination.page, "pagination.page"),
      limit: num(pagination.limit, "pagination.limit"),
      total: num(pagination.total, "pagination.total"),
    },
  };
}

export function parseJobsPage(value: unknown): DeliveryPage<JobRow> {
  return parsePage(value, parseJob);
}

export function parseEmailSendsPage(value: unknown): DeliveryPage<EmailSendRow> {
  return parsePage(value, parseSend);
}

export function parseRequeueResults(value: unknown): RequeueResult[] {
  const data = obj(value, "response");
  if (!Array.isArray(data.results)) throw new ShapeError("delivery: results is not an array");
  return data.results.map((item, index) => {
    const raw = obj(item, `results[${index}]`);
    const result: RequeueResult = {
      id: str(raw.id, `results[${index}].id`),
      ok: raw.ok === true,
    };
    if (typeof raw.error === "string") result.error = raw.error;
    return result;
  });
}

// ---- filters ---------------------------------------------------------------

/** "Stuck" means unpublished for this long, for jobs and for sends alike. */
const STUCK_MINUTES = "15";

export const JOB_VIEWS = [
  { value: "needs-attention", label: "Needs attention" },
  { value: "stuck", label: "Stuck" },
  { value: "given-up", label: "Given up" },
  { value: "all", label: "All" },
] as const;

export const EMAIL_VIEWS = [
  { value: "failed", label: "Failed" },
  { value: "bounced", label: "Bounced" },
  { value: "complained", label: "Complained" },
  { value: "stuck", label: "Stuck sending" },
  { value: "all", label: "All" },
] as const;

export const DEFAULT_JOB_VIEW = "needs-attention";
export const DEFAULT_EMAIL_VIEW = "failed";

export type DeliveryQuery = Record<string, string>;

/** A view id to the params mark8ly reads. An id nobody offered gets the default. */
export function jobQuery(view: string | undefined): DeliveryQuery {
  switch (view) {
    case "stuck":
      return { older_than_minutes: STUCK_MINUTES };
    case "given-up":
      return { status: "dead_lettered" };
    case "all":
      return {};
    default:
      return { status: "failed" };
  }
}

export function emailQuery(view: string | undefined): DeliveryQuery {
  switch (view) {
    case "bounced":
      return { status: "bounced" };
    case "complained":
      return { status: "complained" };
    case "stuck":
      return { stuck_minutes: STUCK_MINUTES };
    case "all":
      return {};
    default:
      return { status: "failed" };
  }
}

/** platform-api's own job id pattern; refused here so a bad id never leaves. */
export function isValidJobId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(id);
}

// ---- sentences -------------------------------------------------------------

export type DeliveryVerb = "list" | "retry" | "give-up";

const GENERIC: Record<DeliveryVerb, string> = {
  list: "Delivery health could not be read.",
  retry: "The job could not be retried. Nothing was changed for certain — check the list.",
  "give-up": "The job could not be given up on. Nothing was changed for certain — check the list.",
};

/** Structural, never `instanceof` — see this module's header. */
export function deliveryFailureMessage(verb: DeliveryVerb, caught: unknown): string {
  const raw = typeof caught === "object" && caught !== null ? (caught as Record<string, unknown>) : {};
  const status = typeof raw.status === "number" ? raw.status : undefined;
  const code = typeof raw.code === "string" ? raw.code : undefined;

  if (status === 409 || code === "CONFLICT") {
    return "That job was already delivered, so there is nothing to do. The list has been refreshed.";
  }
  if (status === 404 || code === "NOT_FOUND") {
    return "No such job — it may have been cleared. The list has been refreshed.";
  }
  if (code === "NOT_IMPLEMENTED") {
    return verb === "list"
      ? "No product in this deployment reports delivery health, so there is nothing to show. This is a configuration state, not an outage."
      : "Retry and give-up are not available from mark8ly yet, so nothing was changed.";
  }
  if (code === "SERVICE_UNAVAILABLE") {
    return "mark8ly could not be reached. Nothing happened — retry once it answers.";
  }
  if (code === "EXTERNAL_SERVICE_ERROR") {
    return "mark8ly answered and refused this request. Nothing was changed — check the product before retrying.";
  }
  if (code === "BAD_REQUEST") {
    return `${GENERIC[verb]} The request was refused as malformed.`;
  }
  return GENERIC[verb];
}

/** One id's failure in a bulk retry, in words. Unknown codes stay visible. */
export function bulkRowSentence(error: string | undefined): string {
  if (error === "already_published") return "Already delivered";
  if (error === "not_found") return "No such job";
  return error ? `Could not retry (${error})` : "Could not retry";
}
