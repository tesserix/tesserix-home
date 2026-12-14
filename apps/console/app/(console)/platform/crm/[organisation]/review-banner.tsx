"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button, Callout, CalloutDescription, Input, Label } from "@tesserix/web";
import type { ReviewState } from "@/lib/crm";
import { reviewOrganisationAction } from "./review-actions";
import { ErrorNote } from "./error-note";

/**
 * A lead that is not approved says so at the top of its page (migration 0060):
 * pending leads wait for the morning audit or a person; rejected ones keep
 * their reason and can be approved instead. Approved leads show no banner.
 */
export function ReviewBanner({
  organisationId,
  reviewState,
  reviewReason,
  reviewedBy,
  reviewedAt,
}: {
  organisationId: string;
  reviewState: ReviewState;
  reviewReason: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");

  if (reviewState === "approved") return null;

  const decide = (decision: "approved" | "rejected") =>
    startTransition(async () => {
      setError(null);
      const result = await reviewOrganisationAction(organisationId, decision, reason);
      if (!result.ok) return setError(result.message);
      setRejecting(false);
      router.refresh();
    });

  const decided =
    reviewedBy && reviewedAt ? ` by ${reviewedBy} on ${new Date(reviewedAt).toLocaleDateString()}` : "";

  return (
    <section aria-label="Review">
      <Callout>
        <CalloutDescription>
          {reviewState === "pending" ? (
            <>Awaiting review. This lead stays out of the team&apos;s queues until it is approved.</>
          ) : (
            <>
              Rejected{decided}
              {reviewReason ? `: ${reviewReason}` : ""}. It stays out of the team&apos;s queues.
            </>
          )}
        </CalloutDescription>
        <div className="mt-3 flex flex-wrap items-end gap-2">
          <Button size="sm" disabled={pending} onClick={() => decide("approved")}>
            Approve
          </Button>
          {reviewState === "pending" && !rejecting ? (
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
        <ErrorNote message={error} />
      </Callout>
    </section>
  );
}
