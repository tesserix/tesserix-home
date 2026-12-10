import type { PreTokenGenerationV2TriggerEvent } from "aws-lambda";
import { CAPABILITIES } from "@tesserix/platform-auth";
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
  it("super-admin gets every capability", async () => {
    const out = await handler(event(["super-admin"]));
    expect(claims(out)).toEqual({ capabilities: [...CAPABILITIES], super_admin: true });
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
  it("returns the same event and tolerates a missing groupConfiguration", async () => {
    const e = event();
    expect(await handler(e)).toBe(e);
    expect(claims(e)).toEqual({ capabilities: [], super_admin: false });
  });
});
