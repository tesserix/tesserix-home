import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@tesserix/platform-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tesserix/platform-auth")>()),
  getCurrentSession: vi.fn(),
}));
vi.mock("@/lib/auth/operator", () => ({ checkOperatorCapabilityLive: vi.fn() }));
vi.mock("@/lib/platform-api", () => ({ putMaintenance: vi.fn() }));

import { CapabilityError, getCurrentSession } from "@tesserix/platform-auth";
import { checkOperatorCapabilityLive } from "@/lib/auth/operator";
import { putMaintenance } from "@/lib/platform-api";
import { setMaintenanceAction } from "./actions";

const on = { active: true, surfaces: ["storefront", "admin", "onboarding"], message: "", ends_at: null };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getCurrentSession).mockResolvedValue({ sub: "sub-1", roles: ["platform", "manage-maintenance"] } as never);
  vi.mocked(checkOperatorCapabilityLive).mockResolvedValue(undefined);
  vi.mocked(putMaintenance).mockResolvedValue({} as never);
});

describe("setMaintenanceAction", () => {
  it("checks both the surface and the verb before writing", async () => {
    expect(await setMaintenanceAction(on)).toEqual({ ok: true });
    const checked = vi.mocked(checkOperatorCapabilityLive).mock.calls.map((c) => c[1]);
    expect(checked).toEqual(["platform", "manage-maintenance"]);
  });

  it("refuses without manage-maintenance and writes nothing", async () => {
    vi.mocked(checkOperatorCapabilityLive).mockImplementation(async (_s, cap) => {
      if (cap === "manage-maintenance") throw new CapabilityError("manage-maintenance");
    });
    const result = await setMaintenanceAction(on);
    expect(result).toEqual({ ok: false, message: "You don't have permission to change maintenance mode." });
    expect(putMaintenance).not.toHaveBeenCalled();
  });

  it("pins the product and drops unknown surfaces a forged client sends", async () => {
    await setMaintenanceAction({ ...on, surfaces: ["admin", "checkout"], message: "  Back at 3pm  " });
    expect(putMaintenance).toHaveBeenCalledWith("mark8ly", {
      active: true, surfaces: ["admin"], message: "Back at 3pm", ends_at: null,
    });
  });

  it("refuses on with no surfaces", async () => {
    expect((await setMaintenanceAction({ ...on, surfaces: [] })).ok).toBe(false);
    expect(putMaintenance).not.toHaveBeenCalled();
  });

  it("refuses an expected end in the past", async () => {
    expect((await setMaintenanceAction({ ...on, ends_at: "2000-01-01T00:00:00Z" })).ok).toBe(false);
    expect(putMaintenance).not.toHaveBeenCalled();
  });

  it("turning off clears surfaces, message and end", async () => {
    await setMaintenanceAction({ active: false, surfaces: ["admin"], message: "x", ends_at: "2999-01-01T00:00:00Z" });
    expect(putMaintenance).toHaveBeenCalledWith("mark8ly", { active: false, surfaces: [], message: null, ends_at: null });
  });

  it("does not leak an upstream error to the UI", async () => {
    vi.mocked(putMaintenance).mockRejectedValue(new Error("platform-api 500: secret detail"));
    const result = await setMaintenanceAction(on);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("secret detail");
  });
});
