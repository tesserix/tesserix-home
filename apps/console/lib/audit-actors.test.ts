import { describe, expect, it, vi } from "vitest";
import { resolveActors } from "./audit-actors";

const SUB = "a1d33d4a-a0c1-70bf-a494-584c35824eb6";

describe("who an audit row names", () => {
  it("passes emails through, names agents, and calls a session-less refusal a signed-out visitor", async () => {
    const lookup = vi.fn();
    const map = await resolveActors(["demo@mark8ly.com", "agent:muse", "agent:claude-audit", "unknown"], { lookup });
    expect(map.get("demo@mark8ly.com")).toEqual({ label: "demo@mark8ly.com", email: "demo@mark8ly.com" });
    expect(map.get("agent:muse")?.label).toBe("Muse");
    expect(map.get("agent:claude-audit")?.label).toBe("Claude audit");
    expect(map.get("unknown")?.label).toBe("Signed-out visitor");
    expect(lookup).not.toHaveBeenCalled();
  });

  it("resolves a Cognito id to the person's name, falling back to their email", async () => {
    const named = await resolveActors([SUB], { lookup: async () => ({ name: "Mahesh", email: "m@tesserix.app" }) });
    expect(named.get(SUB)).toEqual({ label: "Mahesh", email: "m@tesserix.app" });
    const unnamed = await resolveActors([SUB], { lookup: async () => ({ email: "m@tesserix.app" }) });
    expect(unnamed.get(SUB)?.label).toBe("m@tesserix.app");
  });

  it.each([
    ["unknown to Cognito", async () => null],
    ["Cognito failing", async () => Promise.reject(new Error("throttled"))],
  ])("labels an id %s as a former account, never failing", async (_name, lookup) => {
    const map = await resolveActors([SUB], { lookup });
    expect(map.get(SUB)?.label).toBe("Former account (a1d33d4a)");
  });

  it("looks each distinct id up once", async () => {
    const lookup = vi.fn(async () => ({ email: "m@tesserix.app" }));
    await resolveActors([SUB, SUB, SUB], { lookup });
    expect(lookup).toHaveBeenCalledTimes(1);
  });
});
