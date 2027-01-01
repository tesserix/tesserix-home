import type { PreTokenGenerationV2TriggerEvent } from "aws-lambda";
import { CAPABILITIES, MACHINE_CAPABILITIES } from "@tesserix/platform-auth";
import { describe, expect, it } from "vitest";
import { handler } from "./pre-token";

const event = (groups?: string[]) =>
  ({
    request: groups ? { groupConfiguration: { groupsToOverride: groups } } : {},
    response: {},
  }) as unknown as PreTokenGenerationV2TriggerEvent;

const claims = (e: PreTokenGenerationV2TriggerEvent) =>
  e.response.claimsAndScopeOverrideDetails?.accessTokenGeneration?.claimsToAddOrOverride;

describe("pre-token", () => {
  it("super-admin gets every operator capability except kill-switch, and no machine capability", async () => {
    const out = claims(await handler(event(["super-admin"]))) as unknown as { capabilities: string[]; super_admin: boolean };
    const machine = MACHINE_CAPABILITIES as readonly string[];
    expect(out.super_admin).toBe(true);
    expect(out.capabilities.filter((c) => machine.includes(c))).toEqual([]);
    expect(out.capabilities).toEqual(CAPABILITIES.filter((c) => !machine.includes(c) && c !== "kill-switch"));
    expect(out.capabilities).toContain("read");
    expect(out.capabilities).toContain("crm-import");
    expect(out.capabilities).not.toContain("product-support");
    expect(out.capabilities).not.toContain("kill-switch");
  });
  it("kill-switch is granted by its own group alongside super-admin", async () => {
    const out = claims(await handler(event(["super-admin", "kill-switch"]))) as unknown as { capabilities: string[] };
    expect(out.capabilities).toContain("kill-switch");
  });
  it("no groups gets nothing", async () => {
    expect(claims(await handler(event([])))).toEqual({ capabilities: [], super_admin: false });
  });
  it("unknown group gets nothing", async () => {
    expect(claims(await handler(event(["marketing"])))).toEqual({ capabilities: [], super_admin: false });
  });
  it.each([["not-super-admin"], ["super-admin-x", "marketing"]])("group names are matched exactly: %j", async (...g) => {
    expect(claims(await handler(event(g.flat() as string[])))).toEqual({ capabilities: [], super_admin: false });
  });
  it("crm-editor gets read and crm only", async () => {
    const e = await handler(event(["crm-editor"]));
    expect(claims(e)).toEqual({ capabilities: ["read", "crm"], super_admin: false });
    expect((claims(e) as unknown as { capabilities: string[] }).capabilities).not.toContain("crm-import");
    expect(e.response.claimsAndScopeOverrideDetails?.idTokenGeneration?.claimsToAddOrOverride).toEqual({ super_admin: false });
  });
  it("super-admin plus crm-editor gets every operator capability", async () => {
    expect(claims(await handler(event(["crm-editor", "super-admin"])))).toEqual(
      claims(await handler(event(["super-admin"]))),
    );
  });
  it("returns the same event and tolerates a missing groupConfiguration", async () => {
    const e = event();
    expect(await handler(e)).toBe(e);
    expect(claims(e)).toEqual({ capabilities: [], super_admin: false });
  });
});
