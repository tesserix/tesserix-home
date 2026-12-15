import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@tesserix/platform-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tesserix/platform-auth")>()),
  getCurrentSession: vi.fn(),
}));
// Leaf calls only; `checkOperatorCapabilityLive` runs for real.
vi.mock("@/lib/platform-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform-api")>()),
  requeueOutbox: vi.fn(),
  requeueOutboxMany: vi.fn(),
  deadLetterOutbox: vi.fn(),
}));

import { getCurrentSession } from "@tesserix/platform-auth";
import { revalidatePath } from "next/cache";
import { deadLetterOutbox, requeueOutbox, requeueOutboxMany } from "@/lib/platform-api";
import { giveUpJobAction, retryJobAction, retryJobsAction } from "./actions";

function signIn(roles: readonly string[] | undefined) {
  vi.mocked(getCurrentSession).mockResolvedValue({
    sub: "sub-1",
    email: "ava@tesserix.app",
    roles,
    iat: 0,
    exp: 0,
  } as never);
}

function refusal(code: string, status: number) {
  return Object.assign(new Error("upstream text"), { status, code });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("AUTH_PROVIDER", "zitadel");
  signIn(["platform"]);
  vi.mocked(requeueOutbox).mockResolvedValue(undefined);
  vi.mocked(deadLetterOutbox).mockResolvedValue(undefined);
  vi.mocked(requeueOutboxMany).mockResolvedValue([]);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("retryJobAction", () => {
  it("retries and refreshes the list", async () => {
    await expect(retryJobAction("job_1")).resolves.toEqual({ ok: true });
    expect(requeueOutbox).toHaveBeenCalledWith("job_1");
    expect(revalidatePath).toHaveBeenCalledWith("/mark8ly/delivery");
  });

  it("refuses an operator without `platform`, and writes nothing", async () => {
    signIn(["crm"]);
    const result = await retryJobAction("job_1");
    expect(result).toMatchObject({ ok: false });
    expect(requeueOutbox).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("refuses an id the module would refuse, without calling it", async () => {
    await expect(retryJobAction("a/b")).resolves.toMatchObject({ ok: false });
    expect(requeueOutbox).not.toHaveBeenCalled();
  });

  it("answers a job delivered meanwhile calmly, and still refreshes the list", async () => {
    vi.mocked(requeueOutbox).mockRejectedValue(refusal("CONFLICT", 409));
    const result = await retryJobAction("job_1");
    expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/already delivered/i) });
    expect(revalidatePath).toHaveBeenCalledWith("/mark8ly/delivery");
  });

  it("says retry is not available when mark8ly does not mount the route", async () => {
    vi.mocked(requeueOutbox).mockRejectedValue(refusal("NOT_IMPLEMENTED", 501));
    const result = await retryJobAction("job_1");
    expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/not available/i) });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("never echoes the upstream message", async () => {
    vi.mocked(requeueOutbox).mockRejectedValue(refusal("EXTERNAL_SERVICE_ERROR", 503));
    const result = await retryJobAction("job_1");
    expect(JSON.stringify(result)).not.toMatch(/upstream text/);
  });
});

describe("giveUpJobAction", () => {
  it("sends the trimmed reason", async () => {
    await expect(giveUpJobAction("job_1", "  bad payload  ")).resolves.toEqual({ ok: true });
    expect(deadLetterOutbox).toHaveBeenCalledWith("job_1", "bad payload");
    expect(revalidatePath).toHaveBeenCalledWith("/mark8ly/delivery");
  });

  it("requires a reason", async () => {
    await expect(giveUpJobAction("job_1", "   ")).resolves.toMatchObject({
      ok: false,
      message: expect.stringMatching(/reason/i),
    });
    expect(deadLetterOutbox).not.toHaveBeenCalled();
  });

  it("caps the reason at 500 characters", async () => {
    await expect(giveUpJobAction("job_1", "x".repeat(501))).resolves.toMatchObject({ ok: false });
    expect(deadLetterOutbox).not.toHaveBeenCalled();
  });

  it("refuses an operator without `platform`", async () => {
    signIn(undefined);
    await expect(giveUpJobAction("job_1", "why")).resolves.toMatchObject({ ok: false });
    expect(deadLetterOutbox).not.toHaveBeenCalled();
  });

  it("answers a job delivered meanwhile calmly", async () => {
    vi.mocked(deadLetterOutbox).mockRejectedValue(refusal("CONFLICT", 409));
    await expect(giveUpJobAction("job_1", "why")).resolves.toMatchObject({
      ok: false,
      message: expect.stringMatching(/already delivered/i),
    });
  });
});

describe("retryJobsAction", () => {
  it("returns every id's own outcome, not one verdict", async () => {
    vi.mocked(requeueOutboxMany).mockResolvedValue([
      { id: "a", ok: true },
      { id: "b", ok: false, error: "already_published" },
    ]);
    const result = await retryJobsAction(["a", "b"]);
    expect(result).toEqual({
      ok: true,
      results: [
        { id: "a", ok: true },
        { id: "b", ok: false, message: "Already delivered" },
      ],
    });
    expect(revalidatePath).toHaveBeenCalledWith("/mark8ly/delivery");
  });

  it("refuses none, more than 100, and a bad id, without calling out", async () => {
    await expect(retryJobsAction([])).resolves.toMatchObject({ ok: false });
    await expect(
      retryJobsAction(Array.from({ length: 101 }, (_, i) => `j${i}`)),
    ).resolves.toMatchObject({ ok: false, message: expect.stringMatching(/100/) });
    await expect(retryJobsAction(["ok", "no good"])).resolves.toMatchObject({ ok: false });
    expect(requeueOutboxMany).not.toHaveBeenCalled();
  });

  it("refuses an operator without `platform`", async () => {
    signIn(["crm"]);
    await expect(retryJobsAction(["a"])).resolves.toMatchObject({ ok: false });
    expect(requeueOutboxMany).not.toHaveBeenCalled();
  });

  it("says retry is not available on a 501", async () => {
    vi.mocked(requeueOutboxMany).mockRejectedValue(refusal("NOT_IMPLEMENTED", 501));
    await expect(retryJobsAction(["a"])).resolves.toMatchObject({
      ok: false,
      message: expect.stringMatching(/not available/i),
    });
  });
});
