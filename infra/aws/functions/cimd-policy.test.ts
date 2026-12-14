import {
  CreateCIMDPolicyCommand,
  ListCIMDPoliciesCommand,
  UpdateCIMDPolicyCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { describe, expect, it, vi } from "vitest";
import { CLAUDE_METADATA_URLS, applyCimdPolicy } from "./cimd-policy";

function fake(existing: { PolicyName: string; CIMDPolicyId: string }[]) {
  return {
    send: vi.fn(async (command: unknown) => {
      if (command instanceof ListCIMDPoliciesCommand) return { CIMDPolicies: existing };
      if (command instanceof CreateCIMDPolicyCommand) return { CIMDPolicy: { CIMDPolicyId: "new-1" } };
      if (command instanceof UpdateCIMDPolicyCommand) return { CIMDPolicy: { CIMDPolicyId: existing[0].CIMDPolicyId } };
      throw new Error("unexpected command");
    }),
  };
}

const input = { userPoolId: "ap-south-1_X", clientId: "client-1" };

describe("the CIMD policy for Claude", () => {
  it("is created when missing, mapping Claude's two metadata URLs to the connector client", async () => {
    const cognito = fake([]);
    expect(await applyCimdPolicy(input, cognito as never)).toEqual({ policyId: "new-1" });
    const create = cognito.send.mock.calls.map((c) => c[0]).find((c) => c instanceof CreateCIMDPolicyCommand)!;
    expect(create.input).toMatchObject({
      UserPoolId: "ap-south-1_X",
      ClientId: "client-1",
      PolicyName: "claude",
      URLPatterns: [...CLAUDE_METADATA_URLS],
    });
  });

  it("is updated in place when it already exists", async () => {
    const cognito = fake([{ PolicyName: "claude", CIMDPolicyId: "p-7" }]);
    expect(await applyCimdPolicy(input, cognito as never)).toEqual({ policyId: "p-7" });
    const kinds = cognito.send.mock.calls.map((c) => c[0].constructor.name);
    expect(kinds).not.toContain("CreateCIMDPolicyCommand");
    const update = cognito.send.mock.calls.map((c) => c[0]).find((c) => c instanceof UpdateCIMDPolicyCommand)!;
    expect(update.input).toMatchObject({ CIMDPolicyId: "p-7", ClientId: "client-1" });
  });

  it("fails the deploy on an unexpected API error", async () => {
    const cognito = { send: vi.fn(async () => Promise.reject(new Error("AccessDenied"))) };
    await expect(applyCimdPolicy(input, cognito as never)).rejects.toThrow("AccessDenied");
  });
});
