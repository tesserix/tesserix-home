"use server";

import { revalidatePath } from "next/cache";
import { CapabilityError, getCurrentSession } from "@tesserix/platform-auth";

import { onboardingAssignees } from "@/lib/onboarding-assignees";
import { checkOperatorCapabilityLive } from "@/lib/auth/operator";
import { fetchOnboardingDownload, postOnboardingStatus } from "@/lib/platform-api";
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
