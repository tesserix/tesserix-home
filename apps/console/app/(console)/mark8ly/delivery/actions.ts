"use server";

import { revalidatePath } from "next/cache";
import { CapabilityError, getCurrentSession } from "@tesserix/platform-auth";

import { checkOperatorCapabilityLive } from "@/lib/auth/operator";
import {
  bulkRowSentence,
  deliveryFailureMessage,
  isValidJobId,
  type DeliveryVerb,
} from "@/lib/delivery";
import { deadLetterOutbox, requeueOutbox, requeueOutboxMany } from "@/lib/platform-api";

// `platform`, what mark8ly itself checks and what every `/v1/delivery` route
// requires. mark8ly audits these writes (`outbox.requeued`,
// `outbox.dead_lettered`), so there is no console-side audit row: the writer
// audits.

export type DeliveryActionResult = { ok: true } | { ok: false; message: string };

export interface BulkRetryRow {
  id: string;
  ok: boolean;
  /** Present when `ok` is false. */
  message?: string;
}

export type BulkRetryResult =
  | { ok: true; results: BulkRetryRow[] }
  | { ok: false; message: string };

const LIST_PATH = "/mark8ly/delivery";
const NO_PERMISSION = "You don't have permission to work with mark8ly's delivery queue.";
const MAX_BULK = 100;
const MAX_REASON = 500;

/**
 * 409 and 404 mean the list the operator is looking at is stale (delivered or
 * cleared meanwhile), so those refresh it too. Anything else changed nothing.
 */
function failure(verb: DeliveryVerb, cause: unknown): { ok: false; message: string } {
  if (cause instanceof CapabilityError) return { ok: false, message: NO_PERMISSION };
  const status = (cause as { status?: unknown } | null)?.status;
  if (status === 409 || status === 404) revalidatePath(LIST_PATH);
  return { ok: false, message: deliveryFailureMessage(verb, cause) };
}

async function authorise(): Promise<void> {
  const session = await getCurrentSession();
  await checkOperatorCapabilityLive(session, "platform");
}

export async function retryJobAction(id: string): Promise<DeliveryActionResult> {
  if (!isValidJobId(id)) return { ok: false, message: "That is not a valid job id." };
  try {
    await authorise();
    await requeueOutbox(id);
  } catch (cause) {
    return failure("retry", cause);
  }
  revalidatePath(LIST_PATH);
  return { ok: true };
}

export async function giveUpJobAction(id: string, reason: string): Promise<DeliveryActionResult> {
  if (!isValidJobId(id)) return { ok: false, message: "That is not a valid job id." };
  const trimmed = reason.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: "Say why you are giving up on this job — the reason is kept." };
  }
  if (trimmed.length > MAX_REASON) {
    return { ok: false, message: `Keep the reason to ${MAX_REASON} characters or fewer.` };
  }
  try {
    await authorise();
    await deadLetterOutbox(id, trimmed);
  } catch (cause) {
    return failure("give-up", cause);
  }
  revalidatePath(LIST_PATH);
  return { ok: true };
}

/**
 * Retry several. The answer is per id: mark8ly always answers 200 with a
 * result for each, so one delivered-meanwhile job must not read as the whole
 * batch failing.
 */
export async function retryJobsAction(ids: string[]): Promise<BulkRetryResult> {
  if (ids.length === 0) return { ok: false, message: "Select at least one job." };
  if (ids.length > MAX_BULK) {
    return { ok: false, message: `Retry up to ${MAX_BULK} jobs at a time.` };
  }
  if (!ids.every(isValidJobId)) return { ok: false, message: "One of the selected ids is not valid." };
  let results;
  try {
    await authorise();
    results = await requeueOutboxMany(ids);
  } catch (cause) {
    return failure("retry", cause);
  }
  revalidatePath(LIST_PATH);
  return {
    ok: true,
    results: results.map((row) =>
      row.ok ? { id: row.id, ok: true } : { id: row.id, ok: false, message: bulkRowSentence(row.error) },
    ),
  };
}
