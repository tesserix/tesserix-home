import { expect, it, vi } from "vitest";

const { write, gate, directory } = vi.hoisted(() => ({
  write: vi.fn(), gate: vi.fn(), directory: vi.fn(async () => [{ email: "lee@example.test" }]),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@tesserix/platform-auth", () => ({
  getCurrentSession: async () => ({ email: "me@example.test", sub: "self" }),
  CapabilityError: class extends Error {},
}));
vi.mock("@/lib/auth/operator", () => ({ checkOperatorCapabilityLive: gate }));
vi.mock("@/lib/platform-api", () => ({ postOnboardingStatus: write, fetchOnboardingDownload: vi.fn() }));
vi.mock("@/lib/onboarding-assignees", () => ({ onboardingAssignees: directory }));
import { changeRequestStatus } from "./actions";

const id = "11111111-1111-4111-8111-111111111111";
it("rejects arbitrary text and stale selections before writing", async () => {
  const result = await changeRequestStatus("production", id, "in_progress", "", "former@example.test");
  expect(result.ok).toBe(false);
  expect(write).not.toHaveBeenCalled();
});
it("checks live development permissions and sends the selected responder and trimmed note", async () => {
  const result = await changeRequestStatus("development", id, "ready_for_review", "  Verified  ", "lee@example.test");
  expect(result.ok).toBe(true);
  expect(gate).toHaveBeenCalledWith(expect.anything(), "platform");
  expect(gate).toHaveBeenCalledWith(expect.anything(), "respond");
  expect(write).toHaveBeenCalledWith("development", id, {
    status: "ready_for_review", staff_note: "Verified", assignee: "lee@example.test",
  });
});

import { fetchOnboardingDownload } from "@/lib/platform-api";
import { getArchiveChunk } from "./actions";
import { get } from "node:https";
import { Readable } from "node:stream";
vi.mock("node:https", () => ({ get: vi.fn() }));

it("checks permission for each chunk and never fetches after access ends", async () => {
  gate.mockRejectedValueOnce(new Error("revoked"));
  expect((await getArchiveChunk("production", id, id, 0, 3)).ok).toBe(false);
  expect(get).not.toHaveBeenCalled();
});
it("returns only the requested range from private storage", async () => {
  vi.mocked(fetchOnboardingDownload).mockResolvedValue({ url: "https://test.s3.ap-south-1.amazonaws.com/example", expiresAt: "" });
  vi.mocked(get).mockImplementationOnce(((_url: URL, options: {headers: {Range: string}}, callback: (r: Readable) => void) => {
    expect(options.headers.Range).toBe("bytes=0-2");
    callback(Object.assign(Readable.from([Buffer.from("abc")]), {
      statusCode: 206, headers: { "content-range": "bytes 0-2/3", "content-length": "3" },
    }));
    return { on: vi.fn() };
  }) as unknown as typeof get);
  expect(await getArchiveChunk("production", id, id, 0, 3)).toEqual({ ok: true, value: "YWJj" });
});
