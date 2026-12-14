import {
  CognitoIdentityProviderClient,
  CreateCIMDPolicyCommand,
  ListCIMDPoliciesCommand,
  UpdateCIMDPolicyCommand,
  type CIMDPolicySummaryType,
} from "@aws-sdk/client-cognito-identity-provider";

/**
 * Applies the staff pool's CIMD policy for Claude on every deploy (invoked by
 * `CimdPolicyRun` in sst.config.ts). The policy lets Claude sign people in
 * with its published Client ID Metadata Document, mapped to the
 * `ClaudeConnector` app client, so nobody registers a client by hand.
 * Pulumi has no CIMD resource yet, hence this function.
 *
 * Idempotent: an existing policy named `claude` is updated in place. Any API
 * error is thrown, so a deploy that cannot apply the policy fails loudly.
 */

/** Claude's published metadata documents: the hosted apps (incl. Duet), and Claude Code. */
export const CLAUDE_METADATA_URLS = [
  "https://claude.ai/oauth/mcp-oauth-client-metadata",
  "https://claude.ai/oauth/claude-code-client-metadata",
] as const;

const POLICY_NAME = "claude";

type Sender = Pick<CognitoIdentityProviderClient, "send">;

export async function applyCimdPolicy(
  input: { userPoolId: string; clientId: string },
  cognito: Sender = new CognitoIdentityProviderClient({}),
): Promise<{ policyId: string }> {
  let existing: CIMDPolicySummaryType | undefined;
  let next: string | undefined;
  do {
    const page = await cognito.send(new ListCIMDPoliciesCommand({ UserPoolId: input.userPoolId, NextToken: next }));
    existing = page.CIMDPolicies?.find((p) => p.PolicyName === POLICY_NAME);
    next = existing ? undefined : page.NextToken;
  } while (next);

  if (existing?.CIMDPolicyId) {
    const updated = await cognito.send(
      new UpdateCIMDPolicyCommand({
        UserPoolId: input.userPoolId,
        CIMDPolicyId: existing.CIMDPolicyId,
        ClientId: input.clientId,
        PolicyName: POLICY_NAME,
        URLPatterns: [...CLAUDE_METADATA_URLS],
      }),
    );
    return { policyId: updated.CIMDPolicy?.CIMDPolicyId ?? existing.CIMDPolicyId };
  }

  const created = await cognito.send(
    new CreateCIMDPolicyCommand({
      UserPoolId: input.userPoolId,
      ClientId: input.clientId,
      PolicyName: POLICY_NAME,
      URLPatterns: [...CLAUDE_METADATA_URLS],
    }),
  );
  const policyId = created.CIMDPolicy?.CIMDPolicyId;
  if (!policyId) throw new Error("cimd-policy: Cognito returned no policy id");
  return { policyId };
}

export async function handler(event: { userPoolId: string; clientId: string }): Promise<{ policyId: string }> {
  return applyCimdPolicy(event);
}
