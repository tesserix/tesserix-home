import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@tesserix/platform-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tesserix/platform-auth")>()),
  getCurrentSession: vi.fn(),
}));
vi.mock("@/lib/auth/operator", () => ({ checkOperatorCapabilityLive: vi.fn() }));
vi.mock("@/lib/platform-api", () => ({ putMaintenance: vi.fn() }));
vi.mock("@/lib/db/tesserix", () => ({ tesserixQuery: vi.fn() }));
vi.mock("@/lib/dev-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/dev-runtime")>()),
  dispatchDevRuntime: vi.fn(),
}));
// Runs the operation and keeps what it would audit, like the real one minus the database.
const audited: { actor: string; target?: string; action: string }[] = [];
vi.mock("@/lib/db/audit-repo", () => ({
  auditedOperation: vi.fn(async (spec: { actor: string; target?: string; operation: () => Promise<unknown>; describe: (r: unknown) => { action: string } }) => {
    const result = await spec.operation();
    audited.push({ actor: spec.actor, target: spec.target, action: spec.describe(result).action });
    return result;
  }),
}));

import { CapabilityError, getCurrentSession } from "@tesserix/platform-auth";
import { checkOperatorCapabilityLive } from "@/lib/auth/operator";
import { dispatchDevRuntime } from "@/lib/dev-runtime";
import { putMaintenance } from "@/lib/platform-api";
import { tesserixQuery } from "@/lib/db/tesserix";
import { devRuntimeAction, setMaintenanceAction } from "./actions";

const on = { environment: "production" as const, active: true, surfaces: ["storefront", "admin", "onboarding"], message: "", ends_at: null };

beforeEach(() => {
  vi.clearAllMocks();
  audited.length = 0;
  vi.mocked(getCurrentSession).mockResolvedValue({ sub: "sub-1", roles: ["platform", "manage-maintenance"] } as never);
  vi.mocked(checkOperatorCapabilityLive).mockResolvedValue(undefined);
  vi.mocked(putMaintenance).mockResolvedValue({} as never);
  vi.mocked(tesserixQuery).mockResolvedValue([]);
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
    expect(putMaintenance).toHaveBeenCalledWith("mark8ly", "production", {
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
    await setMaintenanceAction({ environment: "production", active: false, surfaces: ["admin"], message: "x", ends_at: "2999-01-01T00:00:00Z" });
    expect(putMaintenance).toHaveBeenCalledWith("mark8ly", "production", { active: false, surfaces: [], message: null, ends_at: null });
  });

  it("does not leak an upstream error to the UI", async () => {
    vi.mocked(putMaintenance).mockRejectedValue(new Error("platform-api 500: secret detail"));
    const result = await setMaintenanceAction(on);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("secret detail");
  });

  it("writes the environment it was given, and refuses one it does not know", async () => {
    await setMaintenanceAction({ ...on, environment: "development" });
    expect(vi.mocked(putMaintenance).mock.calls[0]?.[1]).toBe("development");
    vi.mocked(putMaintenance).mockClear();
    expect((await setMaintenanceAction({ ...on, environment: "staging" as never })).ok).toBe(false);
    expect(putMaintenance).not.toHaveBeenCalled();
  });
});

describe("devRuntimeAction", () => {
  it("won't start development while the Billing page has its spend stopped", async () => {
    vi.mocked(tesserixQuery).mockResolvedValue([{ id: "1" }]);
    expect(await devRuntimeAction("start")).toEqual({
      ok: false,
      message: "Billing has stopped spend for mark8ly development. Bring it back from the Billing page.",
    });
    expect(dispatchDevRuntime).not.toHaveBeenCalled();
    expect(vi.mocked(tesserixQuery).mock.calls[0]?.[1]).toEqual(["mark8ly-development"]);
  });

  it("still stops development while spend is stopped, without asking Billing", async () => {
    vi.mocked(tesserixQuery).mockResolvedValue([{ id: "1" }]);
    expect(await devRuntimeAction("stop")).toEqual({ ok: true });
    expect(tesserixQuery).not.toHaveBeenCalled();
  });

  it("won't start development when Billing's switches can't be read", async () => {
    vi.mocked(tesserixQuery).mockRejectedValue(new Error("db down"));
    expect(await devRuntimeAction("start")).toEqual({
      ok: false,
      message: "Couldn't check the Billing page's switches, so development wasn't started. Try again.",
    });
    expect(dispatchDevRuntime).not.toHaveBeenCalled();
  });

  it("checks platform and manage-development, dispatches, and audits who asked", async () => {
    expect(await devRuntimeAction("stop")).toEqual({ ok: true });
    expect(vi.mocked(checkOperatorCapabilityLive).mock.calls.map((c) => c[1])).toEqual(["platform", "manage-development"]);
    expect(dispatchDevRuntime).toHaveBeenCalledWith("stop");
    expect(audited).toEqual([{ actor: "sub-1", target: "mark8ly/development", action: "development.stop" }]);
  });

  it("refuses without manage-development and dispatches nothing", async () => {
    vi.mocked(checkOperatorCapabilityLive).mockImplementation(async (_s, cap) => {
      if (cap === "manage-development") throw new CapabilityError("manage-development");
    });
    expect(await devRuntimeAction("start")).toEqual({ ok: false, message: "You don't have permission to start or stop development." });
    expect(dispatchDevRuntime).not.toHaveBeenCalled();
  });

  it("refuses an action the workflow does not have", async () => {
    expect((await devRuntimeAction("destroy")).ok).toBe(false);
    expect(dispatchDevRuntime).not.toHaveBeenCalled();
  });

  it("does not leak a GitHub error to the UI", async () => {
    vi.mocked(dispatchDevRuntime).mockRejectedValue(new Error("HTTP 401 bad credentials ghp_x"));
    const result = await devRuntimeAction("start");
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("ghp_");
  });
});
