import { describe, expect, it } from "vitest";

import {
  formatWhen,
  nextStatuses,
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
    expect(nextStatuses("requested")).toContain("completed");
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
