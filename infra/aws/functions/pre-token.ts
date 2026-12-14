import type { PreTokenGenerationV2TriggerEvent } from "aws-lambda";
import { CAPABILITIES, MACHINE_CAPABILITIES, type Capability } from "@tesserix/platform-auth";

// Operators get every capability except the machine-only ones: platform-api treats a
// holder of `product-support` as a product machine and refuses it the ticket queue.
const OPERATOR_CAPABILITIES = CAPABILITIES.filter(
  (c) => !(MACHINE_CAPABILITIES as readonly string[]).includes(c),
);

// Cognito group -> capabilities (#691 moves this to the database).
const GROUP_CAPABILITIES: Record<string, readonly Capability[]> = {
  "super-admin": OPERATOR_CAPABILITIES,
  // The social media team: the CRM only, no CSV import, delete or bulk send.
  "crm-editor": ["read", "crm"],
};

export async function handler(
  event: PreTokenGenerationV2TriggerEvent,
): Promise<PreTokenGenerationV2TriggerEvent> {
  const groups = event.request.groupConfiguration?.groupsToOverride ?? [];
  const superAdmin = groups.includes("super-admin");
  const granted = new Set(groups.flatMap((g) => (Object.hasOwn(GROUP_CAPABILITIES, g) ? GROUP_CAPABILITIES[g] : [])));
  // @types/aws-lambda types claim values as string; Cognito V2 accepts arrays and booleans.
  const claims = (c: Record<string, unknown>) => c as Record<string, string>;
  event.response = {
    claimsAndScopeOverrideDetails: {
      accessTokenGeneration: {
        claimsToAddOrOverride: claims({
          // Vocabulary order, so the claim is the same whatever order the groups arrive in.
          capabilities: CAPABILITIES.filter((c) => granted.has(c)),
          super_admin: superAdmin,
        }),
      },
      idTokenGeneration: { claimsToAddOrOverride: claims({ super_admin: superAdmin }) },
    },
  };
  return event;
}
