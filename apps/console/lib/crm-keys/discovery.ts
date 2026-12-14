import { RESOURCE_URL } from "./oauth-resource";

/**
 * OAuth discovery for the CRM connector (RFC 9728 protected-resource metadata
 * and RFC 8414 authorization-server metadata).
 *
 * The authorization server is the staff Cognito pool, but the metadata Claude
 * reads is served here: Cognito's own discovery omits `none` from the token
 * auth methods once CIMD is on, and Claude then falls back to client
 * registration instead of its published identity (anthropics/claude-ai-mcp
 * #1372). Built from configuration, not fetched, so it never depends on a
 * network call.
 */

export const CONSOLE_ORIGIN = "https://console.tesserix.app";
const SCOPES = ["openid", "email", "profile"];

export const RESOURCE_METADATA_URL = `${CONSOLE_ORIGIN}/.well-known/oauth-protected-resource/api/mcp`;

/** The 401's challenge: where Claude finds out how to sign in. */
export const WWW_AUTHENTICATE = `Bearer resource_metadata="${RESOURCE_METADATA_URL}", scope="${SCOPES.join(" ")}"`;

export function protectedResourceMetadata() {
  return {
    resource: RESOURCE_URL,
    authorization_servers: [CONSOLE_ORIGIN],
    scopes_supported: SCOPES,
    bearer_methods_supported: ["header"],
    resource_name: "Tesserix CRM",
  };
}

export function authorizationServerMetadata(
  env: { issuer?: string; domain?: string } = {
    issuer: process.env.COGNITO_ISSUER,
    domain: process.env.COGNITO_DOMAIN,
  },
) {
  return {
    issuer: CONSOLE_ORIGIN,
    authorization_endpoint: `${env.domain}/oauth2/authorize`,
    token_endpoint: `${env.domain}/oauth2/token`,
    revocation_endpoint: `${env.domain}/oauth2/revoke`,
    jwks_uri: `${env.issuer}/.well-known/jwks.json`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    client_id_metadata_document_supported: true,
    scopes_supported: SCOPES,
  };
}

/** Public, cacheable JSON that any origin may read. */
export function discoveryResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
      "cache-control": "public, max-age=300",
    },
  });
}
