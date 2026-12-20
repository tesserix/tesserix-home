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
vi.mock("@/lib/platform-api", () => ({ postOnboardingStatus: write }));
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
