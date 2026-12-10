import type { PreSignUpTriggerEvent } from "aws-lambda";
import { describe, expect, it, vi } from "vitest";
import { makeHandler } from "./pre-sign-up";

const external = (over: { userName?: string; email?: string } = {}) =>
  ({
    triggerSource: "PreSignUp_ExternalProvider",
    userPoolId: "ap-south-1_pool",
    userName: over.userName ?? "Google_1234567890",
    request: { userAttributes: { email: over.email ?? "Staff@Example.com" } },
    response: {},
  }) as unknown as PreSignUpTriggerEvent;

const user = (status: string, over: Record<string, unknown> = {}) => ({
  Username: "native-uuid",
  UserStatus: status,
  Enabled: true,
  Attributes: [{ Name: "email", Value: "staff@example.com" }],
  ...over,
});

const setup = (users: unknown[]) => {
  const send = vi.fn(async (cmd: { constructor: { name: string } }) =>
    cmd.constructor.name === "ListUsersCommand" ? { Users: users } : {},
  );
  return { send, handler: makeHandler({ send } as never) };
};
const names = (send: ReturnType<typeof setup>["send"]) => send.mock.calls.map((c) => c[0].constructor.name);

describe("pre-sign-up", () => {
  it("links a confirmed native user, then rejects so no duplicate user is created", async () => {
    const { send, handler } = setup([user("CONFIRMED")]);
    await expect(handler(external())).rejects.toThrow("linked");
    expect(names(send)).toEqual(["ListUsersCommand", "AdminLinkProviderForUserCommand"]);
    expect((send.mock.calls[1][0] as { input: unknown }).input).toEqual({
      UserPoolId: "ap-south-1_pool",
      DestinationUser: { ProviderName: "Cognito", ProviderAttributeValue: "native-uuid" },
      SourceUser: { ProviderName: "Google", ProviderAttributeName: "Cognito_Subject", ProviderAttributeValue: "1234567890" },
    });
  });

  it("matches email case-insensitively (queries lowercased, re-checks results)", async () => {
    const { send, handler } = setup([user("CONFIRMED")]);
    await expect(handler(external({ email: "STAFF@EXAMPLE.COM", userName: "google_9" }))).rejects.toThrow("linked");
    expect((send.mock.calls[0][0] as { input: { Filter: string } }).input.Filter).toBe('email = "staff@example.com"');
  });

  it("escapes quotes and backslashes in the filter", async () => {
    const { send, handler } = setup([]);
    await expect(handler(external({ email: 'a"b\\c@example.com' }))).rejects.toThrow("Not invited");
    expect((send.mock.calls[0][0] as { input: { Filter: string } }).input.Filter).toBe('email = "a\\"b\\\\c@example.com"');
  });

  it.each([
    ["FORCE_CHANGE_PASSWORD", [user("FORCE_CHANGE_PASSWORD")]],
    ["no user", []],
    ["two users", [user("CONFIRMED"), user("CONFIRMED", { Username: "other" })]],
    ["disabled user", [user("CONFIRMED", { Enabled: false })]],
    ["email mismatch in result", [user("CONFIRMED", { Attributes: [{ Name: "email", Value: "other@example.com" }] })]],
  ])("rejects without linking: %s", async (_n, users) => {
    const { send, handler } = setup(users);
    await expect(handler(external())).rejects.toThrow("Not invited");
    expect(names(send)).not.toContain("AdminLinkProviderForUserCommand");
  });

  it("rejects a non-Google external provider and a missing email without any lookup", async () => {
    const { send, handler } = setup([user("CONFIRMED")]);
    await expect(handler(external({ userName: "Facebook_1" }))).rejects.toThrow("Not invited");
    await expect(handler(external({ userName: "Google_" }))).rejects.toThrow("Not invited");
    const e = external();
    e.request.userAttributes = {};
    await expect(handler(e)).rejects.toThrow("Not invited");
    expect(send).not.toHaveBeenCalled();
  });

  it("passes admin-create through unchanged", async () => {
    const { send, handler } = setup([]);
    const e = { ...external(), triggerSource: "PreSignUp_AdminCreateUser" } as PreSignUpTriggerEvent;
    expect(await handler(e)).toBe(e);
    expect(send).not.toHaveBeenCalled();
  });
});
