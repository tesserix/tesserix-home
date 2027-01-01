import { describe, expect, it, vi } from "vitest";
import { AdminGetUserCommand } from "@aws-sdk/client-cognito-identity-provider";
import { cognitoOwnerCapabilities } from "./owner";

function fakeCognito(user: { enabled: boolean; groups: string[] } | Error) {
  const send = vi.fn(async (command: unknown) => {
    if (user instanceof Error) throw user;
    return command instanceof AdminGetUserCommand
      ? { Enabled: user.enabled }
      : { Groups: user.groups.map((GroupName) => ({ GroupName })) };
  });
  return { send } as unknown as { send: typeof send };
}

describe("a personal key owner's live capabilities", () => {
  it("maps the owner's groups the way the sign-in token does", async () => {
    const lookup = cognitoOwnerCapabilities(fakeCognito({ enabled: true, groups: ["crm-editor"] }) as never, "pool");
    expect(await lookup("sub-1")).toEqual(["read", "crm"]);
  });

  it("never hands a key kill-switch, even when its owner holds it", async () => {
    const lookup = cognitoOwnerCapabilities(fakeCognito({ enabled: true, groups: ["crm-editor", "kill-switch"] }) as never, "pool");
    expect(await lookup("sub-1")).toEqual(["read", "crm"]);
  });

  it("refuses a disabled owner", async () => {
    const lookup = cognitoOwnerCapabilities(fakeCognito({ enabled: false, groups: ["super-admin"] }) as never, "pool");
    expect(await lookup("sub-1")).toBeNull();
  });

  it("asks Cognito once a minute per owner", async () => {
    let t = 0;
    const cognito = fakeCognito({ enabled: true, groups: ["crm-editor"] });
    const lookup = cognitoOwnerCapabilities(cognito as never, "pool", () => t);
    await lookup("sub-1");
    t = 59_000;
    await lookup("sub-1");
    expect(cognito.send).toHaveBeenCalledTimes(2);
    t = 61_000;
    await lookup("sub-1");
    expect(cognito.send).toHaveBeenCalledTimes(4);
  });

  it("refuses when Cognito fails, and asks again next time", async () => {
    const cognito = fakeCognito(new Error("throttled"));
    const lookup = cognitoOwnerCapabilities(cognito as never, "pool");
    expect(await lookup("sub-1")).toBeNull();
    await lookup("sub-1");
    expect(cognito.send).toHaveBeenCalledTimes(2);
  });

  it("refuses when no pool is configured", async () => {
    const lookup = cognitoOwnerCapabilities(fakeCognito({ enabled: true, groups: ["crm-editor"] }) as never, undefined);
    expect(await lookup("sub-1")).toBeNull();
  });
});

describe("the owner record", () => {
  it("carries the owner's email alongside their capabilities", async () => {
    const send = vi.fn(async (command: unknown) =>
      command instanceof AdminGetUserCommand
        ? { Enabled: true, UserAttributes: [{ Name: "email", Value: "ops@tesserix.app" }] }
        : { Groups: [{ GroupName: "crm-editor" }] },
    );
    const { cognitoOwner } = await import("./owner");
    expect(await cognitoOwner({ send } as never, "pool")("sub-1")).toEqual({
      email: "ops@tesserix.app",
      capabilities: ["read", "crm"],
    });
  });
});
