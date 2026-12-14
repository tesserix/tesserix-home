"use server";

import { revalidatePath } from "next/cache";
import { reviewOrganisation, ReviewReasonRequiredError, type ReviewDecision } from "@/lib/db/crm-review";
import { withCrmWrite, type CrmActionResult } from "@/lib/crm-write";

const REASON_REQUIRED_MESSAGE = "Give a reason for rejecting this lead.";

/**
 * Approve or reject a lead in the review holding area. Gated on `crm`, so the
 * social media team (crm-editor) can review and can overrule the morning
 * audit; every decision is audited and left on the lead's history.
 */
export async function reviewOrganisationAction(
  organisationId: string,
  decision: ReviewDecision,
  reason?: string,
): Promise<CrmActionResult> {
  if (decision !== "approved" && decision !== "rejected") {
    return { ok: false, message: "Choose approve or reject." };
  }
  // Checked before the audited write: an incomplete form is not an event.
  if (decision === "rejected" && !reason?.trim()) {
    return { ok: false, message: REASON_REQUIRED_MESSAGE };
  }

  const result = await withCrmWrite(
    organisationId,
    { capability: "crm" },
    (actor) => reviewOrganisation({ organisationId, decision, reason, actor: actor.email }),
    (outcome) => ({
      action: "crm.organisation.review",
      summary: { approved: outcome.to === "approved" ? 1 : 0, rejected: outcome.to === "rejected" ? 1 : 0 },
    }),
    (cause) =>
      cause instanceof ReviewReasonRequiredError ? { ok: false, message: REASON_REQUIRED_MESSAGE } : undefined,
  );
  if (!result.ok) return result;
  revalidatePath(`/platform/crm/${organisationId}`);
  revalidatePath("/platform/crm/organisations");
  return { ok: true };
}
