import type { PreTokenGenerationV2TriggerEvent } from "aws-lambda";
import { SUPER_ADMIN_GROUP, capabilitiesForGroups } from "@tesserix/platform-auth";

// Cognito group -> capabilities lives in @tesserix/platform-auth, shared with personal
// CRM keys so a session and a key can never disagree about what a group grants.
export async function handler(
  event: PreTokenGenerationV2TriggerEvent,
): Promise<PreTokenGenerationV2TriggerEvent> {
  const groups = event.request.groupConfiguration?.groupsToOverride ?? [];
  const superAdmin = groups.includes(SUPER_ADMIN_GROUP);
  // @types/aws-lambda types claim values as string; Cognito V2 accepts arrays and booleans.
  const claims = (c: Record<string, unknown>) => c as Record<string, string>;
  event.response = {
    claimsAndScopeOverrideDetails: {
      accessTokenGeneration: {
        claimsToAddOrOverride: claims({ capabilities: capabilitiesForGroups(groups), super_admin: superAdmin }),
      },
      idTokenGeneration: { claimsToAddOrOverride: claims({ super_admin: superAdmin }) },
    },
  };
  return event;
}
