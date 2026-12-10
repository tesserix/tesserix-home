import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GET } from "./route";

afterEach(() => vi.unstubAllEnvs());

describe("GET /auth/login with IDENTITY_PROVIDER=cognito", () => {
  it("redirects to Cognito's managed login and sets the state and nonce cookies", async () => {
    vi.stubEnv("IDENTITY_PROVIDER", "cognito");
    vi.stubEnv("COGNITO_ISSUER", "https://cognito-idp.ap-south-1.amazonaws.com/pool");
    vi.stubEnv("COGNITO_DOMAIN", "https://staff.auth.ap-south-1.amazoncognito.com");
    vi.stubEnv("COGNITO_CLIENT_ID", "cid");
    vi.stubEnv("COGNITO_CLIENT_SECRET", "csecret");
    vi.stubEnv("COGNITO_REDIRECT_URI", "http://localhost:3003/auth/callback");

    const res = await GET(new NextRequest("http://localhost:3003/auth/login?returnTo=/crm"));

    const location = new URL(res.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe(
      "https://staff.auth.ap-south-1.amazoncognito.com/oauth2/authorize",
    );
    expect(location.searchParams.get("scope")).toBe("openid email profile");
    expect(location.searchParams.get("nonce")).toBeTruthy();
    const cookies = res.headers.get("set-cookie") ?? "";
    expect(cookies).toContain("cx_oauth_state=");
    expect(cookies).toContain("cx_oidc_nonce=");
  });
});
