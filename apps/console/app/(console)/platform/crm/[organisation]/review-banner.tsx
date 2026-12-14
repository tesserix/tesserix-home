"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button, Callout, CalloutDescription, Input, Label } from "@tesserix/web";
import type { ReviewState } from "@/lib/crm";
import { reviewOrganisationAction } from "./review-actions";
import { ErrorNote } from "./error-note";

/**
 * The lead's review state (migration 0060), at the top of its page.
 *
 * - pending: awaiting the morning audit or a person — Approve or Reject.
 * - rejected: who and why — Approve to overrule.
 * - approved after a review: a quiet "Approved by …" line — Reject to overrule
 *   (the audit approves most Muse leads; a person must be able to disagree).
 * - approved and never reviewed (added by hand, imported): nothing.
 *
 * Controls render only for a session holding `crm`; the action enforces it too.
 */
export function ReviewBanner({
  organisationId,
  reviewState,
  reviewReason,
  reviewedBy,
  reviewedAt,
  canReview,
}: {
  organisationId: string;
  reviewState: ReviewState;
  reviewReason: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  canReview: boolean;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");

  if (reviewState === "approved" && !reviewedBy) return null;

  const decide = (decision: "approved" | "rejected") =>
    startTransition(async () => {
      setError(null);
      const result = await reviewOrganisationAction(
        organisationId,
        decision,
        decision === "rejected" ? reason : undefined,
      );
      if (!result.ok) return setError(result.message);
      setRejecting(false);
      setReason("");
      router.refresh();
    });

  const by = reviewedBy ? ` by ${reviewedBy}` : "";
  const on = reviewedAt ? ` on ${new Date(reviewedAt).toLocaleDateString()}` : "";

  return (
    <section aria-label="Review">
      <Callout>
        <CalloutDescription>
          {reviewState === "pending" ? (
            <>Awaiting review. This lead stays out of the team&apos;s queues until it is approved.</>
          ) : reviewState === "rejected" ? (
            <>
              Rejected{by}
              {on}
              {reviewReason ? `: ${reviewReason}` : ""}. It stays out of the team&apos;s queues.
            </>
          ) : (
            <>
              Approved{by}
              {on}.
            </>
          )}
        </CalloutDescription>
        {canReview ? (
          <div className="mt-3 flex flex-wrap items-end gap-2">
            {reviewState !== "approved" ? (
              <Button size="sm" disabled={pending} onClick={() => decide("approved")}>
                Approve
              </Button>
            ) : null}
            {reviewState !== "rejected" && !rejecting ? (
              <Button size="sm" variant="outline" disabled={pending} onClick={() => setRejecting(true)}>
                Reject
              </Button>
            ) : null}
            {rejecting ? (
              <>
                <div className="flex flex-col gap-1">
                  <Label htmlFor="review-reason">Reason</Label>
                  <Input
                    id="review-reason"
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                    placeholder="e.g. duplicate of another lead"
                  />
                </div>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={pending || !reason.trim()}
                  onClick={() => decide("rejected")}
                >
                  Reject lead
                </Button>
              </>
            ) : null}
          </div>
        ) : null}
        <ErrorNote message={error} />
      </Callout>
    </section>
  );
}
