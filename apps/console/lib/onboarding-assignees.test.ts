import { expect, it, vi } from "vitest";

const { query, owner } = vi.hoisted(() => ({ query: vi.fn(), owner: vi.fn() }));
vi.mock("@/lib/db/tesserix", () => ({ tesserixQuery: query }));
vi.mock("@/lib/crm-keys/owner", () => ({ defaultOwner: () => owner }));
import { onboardingAssignees } from "./onboarding-assignees";

const me = { sub: "self", email: "me@example.test", name: "Sam" };
it("puts me first and excludes disabled, duplicate and non-responding users", async () => {
  query.mockResolvedValue([{ sub: "a" }, { sub: "b" }, { sub: "c" }, { sub: "d" }]);
  owner.mockResolvedValueOnce({ email: "lee@example.test", name: "Lee", capabilities: ["respond"] })
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ email: "reader@example.test", capabilities: ["read"] })
    .mockResolvedValueOnce({ email: "ME@example.test", capabilities: ["respond"] });
  expect(await onboardingAssignees(me, "production")).toEqual([
    { email: me.email, name: "Sam" }, { email: "lee@example.test", name: "Lee" },
  ]);
  expect(query.mock.calls[0]?.[0]).toMatch(/session_expires_at > now\(\)/i);
});
it("requires platform access for development assignees", async () => {
  query.mockResolvedValue([{ sub: "a" }]);
  owner.mockResolvedValue({ email: "lee@example.test", capabilities: ["respond"] });
  expect(await onboardingAssignees(me, "development")).toEqual([{ email: me.email, name: "Sam" }]);
});
it("still allows self-assignment when the directory cannot be read", async () => {
  query.mockRejectedValueOnce(new Error("offline"));
  expect(await onboardingAssignees(me, "production")).toEqual([{ email: me.email, name: "Sam" }]);
});
