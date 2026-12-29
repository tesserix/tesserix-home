"use server";
import { get } from "node:https";

import { revalidatePath } from "next/cache";
import { CapabilityError, getCurrentSession } from "@tesserix/platform-auth";

import { onboardingAssignees } from "@/lib/onboarding-assignees";
import { checkOperatorCapabilityLive } from "@/lib/auth/operator";
import { fetchOnboardingDownload, postOnboardingAIRuns, postOnboardingStatus } from "@/lib/platform-api";
import { isRequestStatus, type QueueEnvironment } from "@/lib/onboarding-requests";

// Downloading a merchant's files and changing a request are `respond` actions, like replying to a
// ticket. The gate is repeated here because hiding a button is UX, not authorization.

export type OnboardingActionResult<T = void> =
  | { ok: true; value: T }
  | { ok: false; message: string };

const NO_PERMISSION = "You don't have permission to work on onboarding requests.";
const UUID = /^[0-9a-fA-F-]{36}$/;

async function guarded<T>(environment: QueueEnvironment, run: (session: NonNullable<Awaited<ReturnType<typeof getCurrentSession>>>) => Promise<T>, failure: string): Promise<OnboardingActionResult<T>> {
  try {
    if (environment !== "production" && environment !== "development") return { ok: false, message: NO_PERMISSION };
    const session = await getCurrentSession();
    if (!session) return { ok: false, message: NO_PERMISSION };
    if (environment === "development") await checkOperatorCapabilityLive(session, "platform");
    await checkOperatorCapabilityLive(session, "respond");
    return { ok: true, value: await run(session) };
  } catch (cause) {
    return { ok: false, message: cause instanceof CapabilityError ? NO_PERMISSION : failure };
  }
}

/** A short-lived link for one file; the platform audits each one it issues. */
export async function getDownloadLink(environment: QueueEnvironment, requestId: string, fileId: string): Promise<OnboardingActionResult<{ url: string }>> {
  if (!UUID.test(requestId) || !UUID.test(fileId)) return { ok: false, message: "That file could not be found." };
  return guarded(environment, async () => ({ url: (await fetchOnboardingDownload(environment, requestId, fileId)).url }),
    "The download link could not be created. Access may have ended because the request is complete.");
}

export async function changeRequestStatus(
  environment: QueueEnvironment,
  requestId: string,
  status: string,
  staffNote: string,
  assignee: string,
): Promise<OnboardingActionResult> {
  if (!UUID.test(requestId)) return { ok: false, message: "That request could not be found." };
  if (!isRequestStatus(status)) return { ok: false, message: `"${status}" is not a request status.` };
  if (typeof assignee !== "string" || !assignee || assignee.length > 200) return { ok: false, message: "Select a signed-in responder." };
  if (typeof staffNote !== "string" || staffNote.length > 2000) return { ok: false, message: "That note is too long." };
  const result = await guarded(
    environment,
    async (session) => {
      const eligible = assignee === session.email ||
        (await onboardingAssignees(session, environment)).some((person) => person.email === assignee);
      if (!eligible) return false;
      await postOnboardingStatus(environment, requestId, { status, staff_note: staffNote.trim(), assignee });
      return true;
    },
    "The status was not changed.",
  );
  if (!result.ok) return result;
  if (!result.value) return { ok: false, message: "That responder is unavailable. Refresh and select someone else." };
  revalidatePath(`/mark8ly/onboarding-assistance/${requestId}`);
  return { ok: true, value: undefined };
}

/** Gives the request's store 3 more AI setup runs, recorded under the operator. Answers the runs now left. */
export async function grantAIRuns(environment: QueueEnvironment, requestId: string): Promise<OnboardingActionResult<number>> {
  if (!UUID.test(requestId)) return { ok: false, message: "That request could not be found." };
  const result = await guarded(environment, async (session) =>
    postOnboardingAIRuns(environment, requestId, { runs: 3, note: `Granted in console by ${session.email}` }),
    "The AI runs were not added.");
  if (result.ok) revalidatePath(`/mark8ly/onboarding-assistance/${requestId}`);
  return result;
}

// Keep each binary server action below the buffered Lambda response limit.
// The client supplies IDs only. Never proxy a client-provided URL or follow redirects.
export async function getArchiveChunk(
  environment: QueueEnvironment, requestId: string, fileId: string, offset: number, size: number,
): Promise<OnboardingActionResult<string>> {
  const failure = { ok: false, message: "Could not read a file. Refresh the request and try again." } as const;
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < 0 || offset >= size || size > 15 * 1024 * 1024) return failure;
  const link = await getDownloadLink(environment, requestId, fileId);
  if (!link.ok) return link;
  const end = Math.min(offset + 3 * 1024 * 1024, size) - 1;
  try {
    const url = new URL(link.value.url);
    if (url.protocol !== "https:" || url.port || !/^[a-z0-9.-]+\.s3(?:\.[a-z0-9-]+)?\.amazonaws\.com$/.test(url.hostname)) return failure;
    const value = await new Promise<Buffer>((resolve, reject) => {
      get(url, { headers: { Range: `bytes=${offset}-${end}` }, signal: AbortSignal.timeout(20000) }, (res) => {
        if (res.statusCode !== 206 || res.headers["content-range"] !== `bytes ${offset}-${end}/${size}` ||
            Number(res.headers["content-length"]) !== end - offset + 1) {
          res.destroy();
          return reject(new Error("Unexpected file range"));
        }
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => resolve(Buffer.concat(chunks)));
      }).on("error", reject);
    });
    // OpenNext may treat the Flight response as text. Preserve arbitrary file bytes.
    return value.length === end - offset + 1 ? { ok: true, value: value.toString("base64") } : failure;
  } catch {
    return failure;
  }
}
