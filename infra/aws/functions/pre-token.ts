import type { PreTokenGenerationV2TriggerEvent } from "aws-lambda";
import { CAPABILITIES, MACHINE_CAPABILITIES } from "@tesserix/platform-auth";

// Operators get every capability except the machine-only ones: platform-api treats a
// holder of `product-support` as a product machine and refuses it the ticket queue.
const OPERATOR_CAPABILITIES = CAPABILITIES.filter(
  (c) => !(MACHINE_CAPABILITIES as readonly string[]).includes(c),
);

// Cognito group -> capabilities. Only super-admin exists for now (#691 moves this to the database).
export async function handler(
  event: PreTokenGenerationV2TriggerEvent,
): Promise<PreTokenGenerationV2TriggerEvent> {
  const groups = event.request.groupConfiguration?.groupsToOverride ?? [];
  const superAdmin = groups.includes("super-admin");
  // @types/aws-lambda types claim values as string; Cognito V2 accepts arrays and booleans.
  const claims = (c: Record<string, unknown>) => c as Record<string, string>;
  event.response = {
    claimsAndScopeOverrideDetails: {
      accessTokenGeneration: {
        claimsToAddOrOverride: claims({
          capabilities: superAdmin ? [...OPERATOR_CAPABILITIES] : [],
          super_admin: superAdmin,
        }),
      },
      idTokenGeneration: { claimsToAddOrOverride: claims({ super_admin: superAdmin }) },
    },
  };
  return event;
}
