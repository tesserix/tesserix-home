import "server-only";

import type { ReviewState } from "../crm";
import { tesserixTx } from "./tesserix";

/**
 * Approving or rejecting a lead in the review holding area (migration 0060,
 * 2026-12-14 spec Part 3). Used by the console's review buttons and, later, by
 * the CRM connector's `review_lead` tool (the morning audit).
 *
 * One transaction: lock the organisation, set the four review columns, and
 * leave a `note` activity carrying who, from → to and the reason, so every
 * decision (including one person overruling the audit) stays on the lead's
 * history. Rejecting never deletes anything.
 */

export type ReviewDecision = Exclude<ReviewState, "pending">;

export interface ReviewOrganisationInput {
  organisationId: string;
  decision: ReviewDecision;
  /** Required to reject; optional to approve. Trimmed; blank is absent. */
  reason?: string;
  /** Who decided: an operator's email, or an agent id such as `agent:claude-audit`. */
  actor: string;
  /** Refuse unless the lead is in this state when locked. Agents review only
   *  `pending` leads, so they can never overrule a person's decision. */
  onlyFrom?: ReviewState;
}

/** The lead was no longer in the state the caller may review from. */
export class ReviewStateChangedError extends Error {
  constructor(readonly current: ReviewState) {
    super(`This lead is ${current}, not awaiting review; only a person can change it now.`);
    this.name = "ReviewStateChangedError";
  }
}

/** A rejection must say why, so the lead's history explains itself. */
export class ReviewReasonRequiredError extends Error {
  constructor() {
    super("A reason is required to reject a lead.");
    this.name = "ReviewReasonRequiredError";
  }
}

export async function reviewOrganisation(
  input: ReviewOrganisationInput,
): Promise<{ from: ReviewState; to: ReviewDecision }> {
  const reason = input.reason?.trim() || null;
  if (input.decision === "rejected" && !reason) throw new ReviewReasonRequiredError();

  return tesserixTx(async (query) => {
    const locked = await query<{ review_state: ReviewState }>(
      `SELECT review_state FROM crm_organisations WHERE id = $1 FOR UPDATE`,
      [input.organisationId],
    );
    const from = locked[0]?.review_state;
    if (!from) {
      throw new Error(`reviewOrganisation: organisation ${input.organisationId} not found`);
    }
    if (input.onlyFrom && from !== input.onlyFrom) throw new ReviewStateChangedError(from);
    // Already decided this way (a stale tab, two reviewers at once): nothing
    // changes, so nothing is written and the original decider stays recorded.
    if (from === input.decision) return { from, to: input.decision };

    await query(
      `UPDATE crm_organisations
          SET review_state = $2, review_reason = $3, reviewed_by = $4, reviewed_at = now(), updated_at = now()
        WHERE id = $1`,
      [input.organisationId, input.decision, reason, input.actor],
    );
    await query(
      `INSERT INTO crm_activities (organisation_id, kind, actor, body, metadata)
       VALUES ($1, 'note', $2, $3, $4::jsonb)`,
      [
        input.organisationId,
        input.actor,
        input.decision === "approved" ? "Approved for the team's queues" : `Rejected: ${reason}`,
        JSON.stringify({ review: { from, to: input.decision, reason } }),
      ],
    );
    return { from, to: input.decision };
  });
}
