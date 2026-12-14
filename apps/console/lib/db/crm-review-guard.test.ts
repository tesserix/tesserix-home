import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `crm-review.integration.test.ts` proves today's team lists leave out pending
 * and rejected leads. This stops tomorrow's: a rewrite of any list module that
 * drops the predicate fails here, before a Muse lead lands in someone's queue.
 * The Go queues carry the same conjunct (queues.go `where`), checked likewise.
 */
const LIST_MODULES = [
  "crm-queue-repo.ts",
  "crm-browse-repo.ts",
  "crm-funnel-repo.ts",
  "crm-handoff-repo.ts",
];

describe("every CRM list module applies the review predicate", () => {
  it.each(LIST_MODULES)("%s", (file) => {
    expect(readFileSync(path.join(__dirname, file), "utf-8")).toContain("reviewApproved(");
  });

  it("platform-api's queues", () => {
    const go = readFileSync(
      path.resolve(__dirname, "../../../../platform-api/internal/modules/crm/internal/repository/queues.go"),
      "utf-8",
    );
    expect(go).toContain(`"g.review_state = 'approved'"`);
  });
});
