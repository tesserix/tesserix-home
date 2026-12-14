import { afterEach, describe, expect, it, vi } from "vitest";

describe("OAuth discovery for the CRM connector", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["root", () => import("./oauth-protected-resource/route")],
    ["path-scoped", () => import("./oauth-protected-resource/api/mcp/route")],
  ])("serves protected-resource metadata (%s) naming the console as authorization server", async (_n, load) => {
    const res = await (await load()).GET();
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.json()).toEqual({
      resource: "https://console.tesserix.app/api/mcp",
      authorization_servers: ["https://console.tesserix.app"],
      scopes_supported: ["openid", "email", "profile"],
      bearer_methods_supported: ["header"],
      resource_name: "Tesserix CRM",
    });
  });

  it("serves authorization-server metadata that lets Claude use its published identity", async () => {
    vi.stubEnv("COGNITO_ISSUER", "https://cognito-idp.ap-south-1.amazonaws.com/pool");
    vi.stubEnv("COGNITO_DOMAIN", "https://tesserix-staff-production.auth.ap-south-1.amazoncognito.com");
    const { GET } = await import("./oauth-authorization-server/route");
    const res = await GET();
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    const body = await res.json();
    expect(body).toMatchObject({
      issuer: "https://console.tesserix.app",
      authorization_endpoint: "https://tesserix-staff-production.auth.ap-south-1.amazoncognito.com/oauth2/authorize",
      token_endpoint: "https://tesserix-staff-production.auth.ap-south-1.amazoncognito.com/oauth2/token",
      revocation_endpoint: "https://tesserix-staff-production.auth.ap-south-1.amazoncognito.com/oauth2/revoke",
      jwks_uri: "https://cognito-idp.ap-south-1.amazonaws.com/pool/.well-known/jwks.json",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
      scopes_supported: ["openid", "email", "profile"],
    });
    expect(body.registration_endpoint).toBeUndefined();
    vi.unstubAllEnvs();
  });
});
