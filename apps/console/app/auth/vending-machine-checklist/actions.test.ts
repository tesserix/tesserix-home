import { expect, it, vi } from "vitest";
import { saveChecklist } from "@/lib/db/vending";
import { vendingUser } from "@/lib/vending-auth";
import { saveAction } from "./actions";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/vending-auth", async original => ({
  ...await original<typeof import("@/lib/vending-auth")>(), vendingUser: vi.fn(),
}));
vi.mock("@/lib/db/vending", () => ({ saveChecklist: vi.fn() }));

const draft = {
  id: "ace121d4-f255-44f9-a2df-53471b6db8ad", revision: 0,
  customer: "Green Gym", site: "Lobby", items: {},
};

it("refuses writes without a dedicated vending session", async () => {
  vi.mocked(vendingUser).mockResolvedValue(null);
  expect((await saveAction(draft)).ok).toBe(false);
  expect(saveChecklist).not.toHaveBeenCalled();
});

it("records the verified editor and returns the persisted revision", async () => {
  vi.mocked(vendingUser).mockResolvedValue("staff-2");
  const saved = { ...draft, revision: 1 };
  vi.mocked(saveChecklist).mockResolvedValue(saved);
  expect(await saveAction(draft)).toEqual({ ok: true, value: saved });
  expect(saveChecklist).toHaveBeenCalledWith(draft, "staff-2");
});

it("requires a vending session before accepting survey answers", async () => {
  const { submitSurvey } = await import("./actions");
  vi.mocked(vendingUser).mockResolvedValue(null);
  expect((await submitSurvey({})).ok).toBe(false);
});
