import { discoveryResponse, protectedResourceMetadata } from "@/lib/crm-keys/discovery";

/** RFC 9728 metadata for the CRM connector (/api/mcp). */
// Dynamic, so the CORS and cache headers are always the route's own.
export const dynamic = "force-dynamic";

export function GET(): Response {
  return discoveryResponse(protectedResourceMetadata());
}
