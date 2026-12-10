import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { issueFormStamp, screenSubmission } from "./form-guard";

const NOW = 1_800_000_000_000;

beforeEach(() => vi.stubEnv("SITE_FORM_SECRET", "form-secret"));
afterEach(() => vi.unstubAllEnvs());

const screen = async (fields: Record<string, unknown>) => {
  const res = screenSubmission(fields, NOW);
  return res ? { status: res.status, body: await res.json() } : null;
};
const stampAt = (msAgo: number) => issueFormStamp(NOW - msAgo);

describe("screenSubmission", () => {
  it("passes a signed stamp between 3 s and 2 h old with an empty honeypot", async () => {
    expect(await screen({ formStamp: stampAt(10_000), hp_field_x: "" })).toBeNull();
    expect(await screen({ formStamp: stampAt(2 * 60 * 60 * 1000 - 1) })).toBeNull();
  });

  it("answers a filled honeypot with the normal success body", async () => {
    expect(await screen({ formStamp: stampAt(10_000), hp_field_x: "http://spam.example" })).toEqual({
      status: 200,
      body: { success: true },
    });
  });

  it("answers a form filled in under 3 s with the normal success body", async () => {
    expect(await screen({ formStamp: stampAt(2_999) })).toEqual({ status: 200, body: { success: true } });
  });

  it.each([
    ["missing", undefined],
    ["not a string", 123],
    ["unsigned", `${NOW - 10_000}`],
    ["forged", `${NOW - 10_000}.AAAA`],
    ["re-dated", stampAt(10_000).replace(/^\d+/, String(NOW - 20_000))],
  ])("refuses a %s stamp with a 400", async (_, formStamp) => {
    expect((await screen({ formStamp }))?.status).toBe(400);
  });

  it("refuses a stamp older than 2 h with a 400 asking for a reload", async () => {
    const r = await screen({ formStamp: stampAt(2 * 60 * 60 * 1000 + 1) });
    expect(r?.status).toBe(400);
    expect(r?.body.error).toMatch(/reload/i);
  });

  it("skips the stamp when no secret is configured outside platform-api mode (GKE, local)", async () => {
    vi.stubEnv("SITE_FORM_SECRET", "");
    expect(issueFormStamp(NOW)).toBe("");
    expect(await screen({})).toBeNull();
  });

  it("fails closed in platform-api mode without a secret", async () => {
    vi.stubEnv("SITE_FORM_SECRET", "");
    vi.stubEnv("SITE_WRITES", "platform-api");
    expect((await screen({ formStamp: "1.x" }))?.status).toBe(400);
  });
});
