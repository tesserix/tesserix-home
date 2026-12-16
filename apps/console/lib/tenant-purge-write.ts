// `server-only`: reads the operator's session and platform API token.
import "server-only";

import { CapabilityError, getCurrentSession } from "@tesserix/platform-auth";
import { checkOperatorCapabilityLive } from "@/lib/auth/operator";
import { auditedOperation } from "@/lib/db/audit-repo";
import { recordDeniedAttempt } from "@/lib/db/denied-attempts";
import { fetchStorePurgePreview, postStorePurge } from "@/lib/platform-api";
import { PlatformApiError } from "@/lib/platform-api-error";
import { apiMessage } from "@/lib/tenant-lifecycle-write";
import {
  ERASURE_REQUEST,
  type StorePurgeInput,
  type StorePurgePreview,
  type StorePurgeResult,
} from "@/lib/tenant-purge";

/**
 * Deleting a suspended mark8ly store (#722).
 *
 * Unlike suspend, the console writes its OWN audit row besides mark8ly's
 * `tenant.purged`: the store and mark8ly's own rows about it are gone
 * afterwards, and this is the record that survives in a database we own.
 * `auditedOperation` also refuses to run the purge when that row cannot be
 * written.
 */
export type StorePurgePreviewOutcome =
  | { ok: true; preview: StorePurgePreview }
  | { ok: false; message: string; gone?: true };

export type StorePurgeOutcome =
  | { ok: true; totalRows: number | null; warning?: string }
  | { ok: false; kind: "stale" | "gone" | "refused" | "unconfirmed" | "error"; message: string };

const NO_PERMISSION = "You do not have permission to delete a store.";
const GONE = "This store no longer exists. It may already have been deleted.";
const STALE = "The store changed since the preview. Review it again.";
const PREVIEW_FAILED = "The deletion preview could not be read. Try again in a moment.";
const NOT_CONFIRMED =
  "The deletion could not be confirmed. Reload the preview to see the store's current state before trying again.";
const CLEANUP_RUNNING = "mark8ly's local cleanup is still running; it retries on its own.";
const UNAUDITED_FROM_API = "deleted, but mark8ly could not write its audit row";
const UNAUDITED = "mark8ly could not write its audit row; the console recorded the deletion.";
const UNCONFIRMED =
  "The delete may or may not have finished — mark8ly didn't answer in time. Check the tenant list in a minute; if the store is still there, try again.";

async function checkCapabilities(session: Awaited<ReturnType<typeof getCurrentSession>>) {
  // `platform` is the surface, `hard-delete` the verb; platform-api checks both too.
  await checkOperatorCapabilityLive(session, "platform");
  await checkOperatorCapabilityLive(session, "hard-delete");
}

/** platform-api's own "no such store" — a codeless 404 is a missing route, not a deletion. */
function isGone(cause: unknown): boolean {
  return cause instanceof PlatformApiError && cause.status === 404 && cause.code === "NOT_FOUND";
}

export async function previewStorePurge(tenantId: string): Promise<StorePurgePreviewOutcome> {
  const session = await getCurrentSession();
  try {
    await checkCapabilities(session);
    return { ok: true, preview: await fetchStorePurgePreview(tenantId) };
  } catch (cause) {
    if (cause instanceof CapabilityError) {
      // Outside any `auditedOperation`, so recorded here (as lifecycle-write does).
      await recordDeniedAttempt({
        actor: session?.sub ?? session?.email ?? "unknown",
        required: cause.required,
        target: `purge preview ${tenantId}`,
        kind: "verb",
      });
      return { ok: false, message: NO_PERMISSION };
    }
    if (isGone(cause)) return { ok: false, message: GONE, gone: true };
    if (cause instanceof PlatformApiError) {
      if (cause.status === 403) return { ok: false, message: NO_PERMISSION };
      return { ok: false, message: apiMessage(cause) ?? PREVIEW_FAILED };
    }
    return { ok: false, message: PREVIEW_FAILED };
  }
}

/** What happened, when the store was deleted — including the two partial answers. */
type Deleted =
  | { kind: "deleted"; result: StorePurgeResult }
  | { kind: "incomplete" }
  | { kind: "unaudited" }
  // No answer: mark8ly may have finished after platform-api gave up waiting.
  | { kind: "unconfirmed" };

/**
 * The request may have reached mark8ly but no verdict came back: platform-api's
 * 503 (its federation call timed out or failed), a gateway's 502/504, or a
 * transport failure on the console's own call. A 4xx is a refusal, never this.
 */
function isUnanswered(cause: PlatformApiError): boolean {
  if (cause.status === undefined) return cause.cause !== undefined;
  return cause.status >= 502 && cause.status <= 504;
}

/**
 * `storeSlugs` must be the preview's, unedited: mark8ly refuses any other set
 * with a 409, which sends the dialog back to a fresh preview.
 */
export async function purgeStore(input: StorePurgeInput): Promise<StorePurgeOutcome> {
  const session = await getCurrentSession();
  // Dropped here as well as in the request body: free text on an erasure
  // request reaches neither the wire nor this function's audit row.
  const sent = input.reasonCode === ERASURE_REQUEST ? { ...input, reason: "" } : input;
  try {
    const done = await auditedOperation<Deleted>({
      actor: session?.sub ?? "unknown",
      target: input.tenantId,
      operation: async () => {
        await checkCapabilities(session);
        try {
          return { kind: "deleted", result: await postStorePurge(sent) };
        } catch (cause) {
          if (!(cause instanceof PlatformApiError)) throw cause;
          // Refused at platform-api: a refusal, so audited like the console's own.
          if (cause.status === 403) throw new CapabilityError("hard-delete");
          // These two mean the store IS gone, so they are recorded, not thrown.
          // Matched on the envelope's code/sentence so a gateway's bare 502 or an
          // unrelated 500 is never recorded as a deletion.
          if (cause.status === 502 && cause.code === "EXTERNAL_SERVICE_ERROR") return { kind: "incomplete" };
          if (cause.status === 500 && apiMessage(cause) === UNAUDITED_FROM_API) return { kind: "unaudited" };
          if (isUnanswered(cause)) return { kind: "unconfirmed" };
          throw cause;
        }
      },
      describe: (done) => ({
        action: "mark8ly.tenant.purge",
        summary:
          done.kind === "deleted" ? { total_rows: done.result.totalRows } : { [`purge_${done.kind}`]: 1 },
        target: done.kind === "deleted" ? `${done.result.tenantName} (${input.tenantId})` : undefined,
      }),
    });
    if (done.kind === "deleted") return { ok: true, totalRows: done.result.totalRows };
    if (done.kind === "incomplete") return { ok: true, totalRows: null, warning: CLEANUP_RUNNING };
    if (done.kind === "unaudited") return { ok: true, totalRows: null, warning: UNAUDITED };
    return { ok: false, kind: "unconfirmed", message: UNCONFIRMED };
  } catch (cause) {
    if (cause instanceof CapabilityError) return { ok: false, kind: "refused", message: NO_PERMISSION };
    if (cause instanceof PlatformApiError) {
      // Stale slugs, or no longer suspended: either way, back to a fresh preview.
      if (cause.status === 409) return { ok: false, kind: "stale", message: apiMessage(cause) ?? STALE };
      if (isGone(cause)) return { ok: false, kind: "gone", message: GONE };
      return { ok: false, kind: "error", message: apiMessage(cause) ?? NOT_CONFIRMED };
    }
    return { ok: false, kind: "error", message: NOT_CONFIRMED };
  }
}
