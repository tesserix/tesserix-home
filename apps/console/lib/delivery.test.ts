import { describe, expect, it } from "vitest";

import {
  bulkRowSentence,
  deliveryFailureMessage,
  emailQuery,
  isValidJobId,
  jobQuery,
  parseEmailSendsPage,
  parseJobsPage,
  parseRequeueResults,
} from "./delivery";

const JOB = {
  id: "job_1",
  tenant_id: "11111111-1111-1111-1111-111111111111",
  aggregate: "order",
  aggregate_id: "o-1",
  event_type: "order.created",
  status: "failed",
  created_at: "2026-12-15T09:00:00Z",
};

const SEND = {
  id: "send_1",
  tenant_id: null,
  store_id: null,
  recipient: "ava@example.com",
  kind: "order_confirmation",
  status: "bounced",
  created_at: "2026-12-15T09:00:00Z",
};

const PAGINATION = { page: 1, limit: 50, total: 1 };

describe("parseJobsPage", () => {
  it("reads a minimal row and a row with every optional field", () => {
    const full = {
      ...JOB,
      age_seconds: 120,
      published_at: "2026-12-15T09:05:00Z",
      error: "boom",
      dead_lettered_at: "2026-12-15T10:00:00Z",
      dead_letter_reason: "bad payload",
    };
    const page = parseJobsPage({ items: [JOB, full], pagination: PAGINATION });
    expect(page.pagination).toEqual(PAGINATION);
    expect(page.items[0]).toEqual(JOB);
    expect(page.items[1]).toEqual(full);
  });

  it("keeps a status it does not know as text", () => {
    const page = parseJobsPage({ items: [{ ...JOB, status: "quarantined" }], pagination: PAGINATION });
    expect(page.items[0]?.status).toBe("quarantined");
  });

  it("refuses a body that is not a list rather than showing an empty one", () => {
    expect(() => parseJobsPage({ pagination: PAGINATION })).toThrow(/items/);
    expect(() => parseJobsPage({ items: [], pagination: { page: 1 } })).toThrow(/pagination/);
    expect(() => parseJobsPage({ items: [{ ...JOB, id: 7 }], pagination: PAGINATION })).toThrow(
      /items\[0\]\.id/,
    );
  });
});

describe("parseEmailSendsPage", () => {
  it("keeps a null tenant and store as null", () => {
    const page = parseEmailSendsPage({
      items: [SEND, { ...SEND, id: "send_2", tenant_id: "t", store_id: "s", error: "mailbox full" }],
      pagination: PAGINATION,
    });
    expect(page.items[0]).toEqual(SEND);
    expect(page.items[1]).toMatchObject({ tenant_id: "t", store_id: "s", error: "mailbox full" });
  });

  it("keeps a status it does not know as text", () => {
    const page = parseEmailSendsPage({ items: [{ ...SEND, status: "deferred" }], pagination: PAGINATION });
    expect(page.items[0]?.status).toBe("deferred");
  });

  it("refuses a row without a recipient", () => {
    const { recipient: _omit, ...rest } = SEND;
    expect(() => parseEmailSendsPage({ items: [rest], pagination: PAGINATION })).toThrow(/recipient/);
  });
});

describe("parseRequeueResults", () => {
  it("reads per-row results", () => {
    expect(
      parseRequeueResults({
        results: [
          { id: "a", ok: true, original_created_at: "2026-12-15T09:00:00Z" },
          { id: "b", ok: false, error: "already_published" },
        ],
      }),
    ).toEqual([
      { id: "a", ok: true },
      { id: "b", ok: false, error: "already_published" },
    ]);
  });

  it("refuses a body without results", () => {
    expect(() => parseRequeueResults({})).toThrow(/results/);
  });
});

describe("filters", () => {
  it("maps each job view to the query mark8ly understands", () => {
    expect(jobQuery("needs-attention")).toEqual({ status: "failed" });
    expect(jobQuery("stuck")).toEqual({ older_than_minutes: "15" });
    expect(jobQuery("given-up")).toEqual({ status: "dead_lettered" });
    expect(jobQuery("all")).toEqual({});
  });

  it("falls back to the default for a value nobody offered", () => {
    expect(jobQuery("nonsense")).toEqual({ status: "failed" });
    expect(jobQuery(undefined)).toEqual({ status: "failed" });
  });

  it("maps each email view", () => {
    expect(emailQuery("failed")).toEqual({ status: "failed" });
    expect(emailQuery("bounced")).toEqual({ status: "bounced" });
    expect(emailQuery("complained")).toEqual({ status: "complained" });
    expect(emailQuery("stuck")).toEqual({ stuck_minutes: "15" });
    expect(emailQuery("all")).toEqual({});
    expect(emailQuery("nonsense")).toEqual({ status: "failed" });
  });
});

describe("isValidJobId", () => {
  it("matches the module's id pattern", () => {
    expect(isValidJobId("abc_DEF-123")).toBe(true);
    expect(isValidJobId("")).toBe(false);
    expect(isValidJobId("a/b")).toBe(false);
    expect(isValidJobId("x".repeat(65))).toBe(false);
  });
});

describe("deliveryFailureMessage", () => {
  const caught = (status: number, code: string) => Object.assign(new Error("x"), { status, code });

  it("says already delivered calmly on a 409", () => {
    expect(deliveryFailureMessage("retry", caught(409, "CONFLICT"))).toMatch(/already delivered/i);
  });

  it("says retry is not available on a 501, without calling it a failure", () => {
    const text = deliveryFailureMessage("retry", caught(501, "NOT_IMPLEMENTED"));
    expect(text).toMatch(/not available/i);
    expect(text).toMatch(/nothing was changed/i);
  });

  it("separates unreachable from refused", () => {
    expect(deliveryFailureMessage("retry", caught(503, "SERVICE_UNAVAILABLE"))).toMatch(/could not be reached/);
    expect(deliveryFailureMessage("retry", caught(503, "EXTERNAL_SERVICE_ERROR"))).toMatch(/refused/);
  });

  it("names a missing job", () => {
    expect(deliveryFailureMessage("give-up", caught(404, "NOT_FOUND"))).toMatch(/no such job/i);
  });

  it("has a generic sentence per verb and never echoes the upstream message", () => {
    const text = deliveryFailureMessage("list", Object.assign(new Error("host db.internal"), { status: 500 }));
    expect(text).not.toMatch(/db\.internal/);
    expect(text).toMatch(/could not be read/);
  });
});

describe("bulkRowSentence", () => {
  it("translates mark8ly's codes and keeps unknown ones visible", () => {
    expect(bulkRowSentence("already_published")).toBe("Already delivered");
    expect(bulkRowSentence("not_found")).toBe("No such job");
    expect(bulkRowSentence("weird")).toBe("Could not retry (weird)");
    expect(bulkRowSentence(undefined)).toBe("Could not retry");
  });
});
