import { describe, expect, it } from "vitest";

import {
  formatUSD,
  formatWhen,
  isRequestStatus,
  nextStatuses,
  parseAIUsageTotals,
  parseDownloadLink,
  parseRequestDetail,
  parseRequestPage,
} from "./onboarding-requests";

const row = {
  id: "r1", tenant_id: "t1", store_name: "Acme", store_slug: "acme", country_code: "AU",
  status: "requested", assignee: "", uploaded_files: 3, slack_notified: false, requested_at: "2026-12-19T01:00:00Z",
};

describe("parseRequestPage", () => {
  it("reads rows and the total", () => {
    const page = parseRequestPage({ rows: [row], pagination: { total: 7 } });
    expect(page.rows[0]).toMatchObject({ storeName: "Acme", status: "requested", uploadedFiles: 3, slackNotified: false });
    expect(page.total).toBe(7);
  });
  it("refuses a malformed page or an unknown status instead of rendering blanks", () => {
    expect(() => parseRequestPage({})).toThrow();
    expect(() => parseRequestPage({ rows: [{ ...row, status: "draft" }] })).toThrow();
    expect(() => parseRequestPage({ rows: [{ ...row, store_name: 5 }] })).toThrow();
  });
});

describe("AI setup runs", () => {
  const usage = { calls: 4, input_tokens: 9000, output_tokens: 7000, usd: 0.0221 };
  it("lists a seller's AI run with its status and cost, with no staff actions", () => {
    const page = parseRequestPage({ rows: [{ ...row, status: "ready_to_check", kind: "ai", ai_usage: usage }] });
    expect(page.rows[0]).toMatchObject({ status: "ready_to_check", kind: "ai", aiUsage: { calls: 4, inputTokens: 9000, outputTokens: 7000, usd: 0.0221 } });
    for (const s of ["reading", "ready_to_check", "creating", "failed", "abandoned"] as const) {
      expect(parseRequestPage({ rows: [{ ...row, status: s }] }).rows[0].status).toBe(s);
      expect(nextStatuses(s)).toEqual([]);
      expect(isRequestStatus(s)).toBe(false);
    }
  });
  it("has no cost for a staff request or a run from before tracking, and refuses a malformed cost", () => {
    expect(parseRequestPage({ rows: [row] }).rows[0]).toMatchObject({ kind: "staff", aiUsage: null });
    expect(parseRequestDetail({ ...row, kind: "ai", ai_usage: usage }).aiUsage?.usd).toBe(0.0221);
    expect(() => parseRequestPage({ rows: [{ ...row, ai_usage: { calls: "4" } }] })).toThrow();
  });
  it("reads the totals", () => {
    expect(parseAIUsageTotals({ days: 30, since: "2026-11-28T00:00:00Z", runs: 12, stores: 3, calls: 40, input_tokens: 1, output_tokens: 2, usd: 0.253 }))
      .toEqual({ days: 30, runs: 12, stores: 3, calls: 40, inputTokens: 1, outputTokens: 2, usd: 0.253 });
    expect(() => parseAIUsageTotals({ days: 30 })).toThrow();
  });
  it("shows small amounts in cents instead of rounding them to $0.00", () => {
    expect(formatUSD(0)).toBe("$0.00");
    expect(formatUSD(0.0042)).toBe("$0.0042");
    expect(formatUSD(0.253)).toBe("$0.25");
    expect(formatUSD(12.5)).toBe("$12.50");
  });
});

describe("parseRequestDetail", () => {
  const detail = { ...row, merchant_note: "hi", consent_at: "2026-12-19T01:00:00Z", access_revoked: false, files: [{ id: "f1", relative_path: "data/a.csv", content_type: "text/csv", size_bytes: 10, uploaded: true }] };
  it("carries consent, access and files", () => {
    const d = parseRequestDetail(detail);
    expect(d.consentAt).not.toBeNull();
    expect(d.accessRevoked).toBe(false);
    expect(d.files[0].relativePath).toBe("data/a.csv");
  });
  it("tolerates a purged request with no files", () => {
    expect(parseRequestDetail({ ...detail, files: undefined, files_deleted: true }).files).toEqual([]);
  });
  it("carries the owner's review: change notes, rounds and the auto-approve date", () => {
    const d = parseRequestDetail({
      ...detail, status: "ready_for_review", review_requested_at: "2026-12-01T09:00:00Z", auto_approve_at: "2026-12-08T09:00:00Z",
      change_requests: [{ note: "Fix the logo", at: "2026-11-30T09:00:00Z" }], change_rounds_used: 1, change_rounds_allowed: 2,
    });
    expect(d.status).toBe("ready_for_review");
    expect(d.changeRequests).toEqual([{ note: "Fix the logo", at: "2026-11-30T09:00:00Z" }]);
    expect(d).toMatchObject({ changeRoundsUsed: 1, changeRoundsAllowed: 2, reviewRequestedAt: "2026-12-01T09:00:00Z", autoApproveAt: "2026-12-08T09:00:00Z" });
    expect(parseRequestDetail({ ...detail, status: "changes_requested" }).changeRequests).toEqual([]);
    expect(() => parseRequestDetail({ ...detail, change_requests: [{ note: 5 }] })).toThrow();
  });
});

describe("parseDownloadLink", () => {
  it("accepts an https link and refuses anything else", () => {
    expect(parseDownloadLink({ url: "https://s.example/x", expires_at: "2026-12-19T01:10:00Z" }).url).toBe("https://s.example/x");
    expect(() => parseDownloadLink({ url: "javascript:alert(1)", expires_at: "x" })).toThrow();
    expect(() => parseDownloadLink({ url: "http://s.example/x", expires_at: "x" })).toThrow();
  });
});

describe("nextStatuses", () => {
  it("never offers a way out of completed", () => {
    expect(nextStatuses("completed")).toEqual([]);
  });
  it("sends open requests for the owner's review instead of completing them", () => {
    for (const s of ["requested", "in_progress", "changes_requested"] as const) {
      expect(nextStatuses(s)).toContain("ready_for_review");
      expect(nextStatuses(s)).not.toContain("completed");
    }
    expect(nextStatuses("ready_for_review")).toEqual([]);
  });
});

describe("statusLabel", () => {
  it("names the review states", async () => {
    const { statusLabel } = await import("./onboarding-requests");
    expect(statusLabel("ready_for_review")).toBe("Ready for review");
    expect(statusLabel("changes_requested")).toBe("Changes requested");
  });
});

describe("environment isolation", () => {
  it("keeps queue filters and request detail in the selected environment", async () => {
    const { queuePath, queueEnvironment, queueApi } = await import("./onboarding-requests");
    expect(queueEnvironment(undefined)).toBe("production");
    expect(queueEnvironment("development")).toBe("development");
    expect(() => queueEnvironment("dev")).toThrow();
    expect(() => queueEnvironment(["development", "production"])).toThrow();
    expect(queuePath("development", "r1")).toBe("/mark8ly/onboarding-assistance/r1?environment=development");
    expect(queuePath("development", undefined, "requested")).toBe("/mark8ly/onboarding-assistance?environment=development&status=requested");
    expect(queueApi("development")).toBe("/v1/development/onboarding-requests");
    expect(queueApi("production")).toBe("/v1/onboarding-requests");
  });
});

describe("formatWhen", () => {
  it("is locale and zone independent", () => {
    expect(formatWhen("2026-12-19T12:26:03Z")).toBe("19 Dec 2026, 12:26 UTC");
    expect(formatWhen(null)).toBe("—");
    expect(formatWhen("nope")).toBe("—");
  });
});
