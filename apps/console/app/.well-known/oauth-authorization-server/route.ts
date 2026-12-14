import { authorizationServerMetadata, discoveryResponse } from "@/lib/crm-keys/discovery";

/** RFC 8414 metadata: the staff Cognito pool, described so Claude uses its published identity. */
export const dynamic = "force-dynamic";

export function GET(): Response {
  return discoveryResponse(authorizationServerMetadata());
}
