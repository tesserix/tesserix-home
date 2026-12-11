import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildAuthorizationUrl,
  cognitoLogoutUrl,
  exchangeCode,
  getOidcConfig,
  identityProvider,
  refreshAccessToken,
  RefreshRefusedError,
  revokeRefreshToken,
  decodeState,
  encodeState,
  safeReturnPath,
  scopesFor,
  type ConsoleOidcConfig,
} from "./oidc";

const CONFIG: ConsoleOidcConfig = {
  issuer: "https://auth.tesserix.app",
  clientId: "386382971877196703",
  clientSecret: "not-a-real-secret",
  redirectUri: "https://console.tesserix.app/auth/callback",
  internalOrgId: "386261254651576970",
  projectId: "386377618200461939",
};

describe("scopes", () => {
  it("does not pin login to an organization when none is configured", () => {
    // Unset keeps the previous behaviour, so this change cannot alter an
    // environment that has not opted in.
    expect(scopesFor(CONFIG)).not.toContain("urn:zitadel:iam:org:id:");
  });

  it("pins login to the configured organization", () => {
    // The scope was removed once, for a reason with a precondition that no
    // longer holds: the same person existed in two orgs, so scoping made
    // Zitadel auto-create and fail with `409 User already exists`. The
    // duplicates were removed on 2026-08-19, and their absence broke login the
    // other way — an unscoped login resolves in the INSTANCE DEFAULT org, which
    // is not where the operators live.
    //
    // Naming the org is what makes the console independent of an instance-wide
    // default that anything else could change.
    const scopes = scopesFor({ ...CONFIG, orgId: "386377229942128837" });

    expect(scopes).toContain("urn:zitadel:iam:org:id:386377229942128837");
  });

  it("keeps the org scope distinct from the project audience", () => {
    // Two different urn prefixes doing two different jobs. Confusing them
    // yields a token with no roles or a login that refuses everyone, and both
    // read as application bugs.
    const scopes = scopesFor({ ...CONFIG, orgId: "999" }).split(" ");

    expect(scopes).toContain("urn:zitadel:iam:org:id:999");
    expect(scopes).toContain(
      "urn:zitadel:iam:org:project:id:386377618200461939:aud",
    );
  });

  it("requests the project audience so roles appear in the token", () => {
    // The belt to the project/application checkboxes' braces. When those are
    // wrong the token is perfectly valid and carries no roles at all, which
    // presents as an application bug rather than a configuration gap.
    expect(scopesFor(CONFIG)).toContain(
      "urn:zitadel:iam:org:project:id:386377618200461939:aud",
    );
  });

  it("requests the standard OIDC scopes", () => {
    const scopes = scopesFor(CONFIG).split(" ");
    expect(scopes).toEqual(expect.arrayContaining(["openid", "profile", "email"]));
  });
});

describe("buildAuthorizationUrl", () => {
  const url = new URL(
    buildAuthorizationUrl(CONFIG, { state: "s.abc", nonce: "n123" }),
  );

  it("targets Zitadel's authorize endpoint", () => {
    expect(url.origin + url.pathname).toBe(
      "https://auth.tesserix.app/oauth/v2/authorize",
    );
  });

  it("requests an authorization code, not an implicit token", () => {
    expect(url.searchParams.get("response_type")).toBe("code");
  });

  it("carries state and nonce", () => {
    expect(url.searchParams.get("state")).toBe("s.abc");
    expect(url.searchParams.get("nonce")).toBe("n123");
  });

  it("never puts the client secret in the authorization URL", () => {
    expect(url.toString()).not.toContain(CONFIG.clientSecret);
  });
});

describe("state round trip", () => {
  it("recovers the nonce and return path", () => {
    const state = encodeState("abc123", "/platform/tickets?status=open");
    expect(decodeState(state)).toEqual({
      nonce: "abc123",
      returnTo: "/platform/tickets?status=open",
      retried: false,
    });
  });

  it.each([
    ["null", null],
    ["empty", ""],
    ["no separator", "abc123"],
    ["empty nonce", ".Zm9v"],
    ["empty path", "abc123."],
    ["too many segments", "abc123.Zm9v.r.r"],
    ["an unrecognised flag", "abc123.Zm9v.x"],
  ])("rejects malformed state: %s", (_label, state) => {
    expect(decodeState(state)).toBeNull();
  });

  it("carries the one-shot retry flag through a round trip", () => {
    const state = encodeState("abc123", "/platform", { retried: true });
    expect(decodeState(state)).toEqual({
      nonce: "abc123",
      returnTo: "/platform",
      retried: true,
    });
  });

  it("still reads a state minted by the previous revision", () => {
    // Mid-rollout a login started on the old code lands on the new code. A
    // `state` this cannot parse is a bad_state failure for a login that was
    // going fine, so the two-segment form has to keep working verbatim.
    const legacy = `abc123.${Buffer.from("/platform").toString("base64url")}`;
    expect(decodeState(legacy)).toEqual({
      nonce: "abc123",
      returnTo: "/platform",
      retried: false,
    });
  });

  it("cannot have the retry guard stripped by a forged state", () => {
    // If an unrecognised third segment decoded as "not a retry", anyone able to
    // hand the browser a state could re-arm the retry forever.
    expect(decodeState("abc123.Zm9v.retried=false")).toBeNull();
  });
});

describe("safeReturnPath", () => {
  it("keeps a same-origin relative path", () => {
    expect(safeReturnPath("/platform/tickets")).toBe("/platform/tickets");
  });

  it("keeps the query and hash", () => {
    expect(safeReturnPath("/platform/tickets?status=open&q=a%20b#row-3")).toBe("/platform/tickets?status=open&q=a%20b#row-3");
  });

  it("keeps a percent-encoded tab: it stays a path segment, not a separator", () => {
    expect(safeReturnPath("/%09/evil.example")).toBe("/%09/evil.example");
  });

  it.each([
    ["an absolute URL", "https://evil.example/steal"],
    ["javascript:", "javascript:alert(1)"],
    ["protocol-relative", "//evil.example"],
    ["backslash variant", "/\\evil.example"],
    ["a backslash later on", "/a\\..\\\\evil.example"],
    ["a tab that parsers drop", "/\t/evil.example"],
    ["a newline that parsers drop", "/\n/evil.example"],
    ["a carriage return", "/\r/evil.example"],
    ["DEL", "/\x7f/evil.example"],
    ["a dot segment that collapses to //", "/.//evil.example"],
    ["a bare word", "platform"],
    ["empty", ""],
    ["null", null],
  ])("refuses %s", (_label, raw) => {
    expect(safeReturnPath(raw)).toBe("/");
  });

  it("refuses an open redirect smuggled through state", () => {
    // `state` survives a round trip through Zitadel and Google, so it must be
    // treated as attacker-influenced even though we generated it.
    const state = encodeState("abc123", "https://evil.example/");
    expect(decodeState(state)?.returnTo).toBe("/");
  });
});

describe("IDENTITY_PROVIDER=cognito", () => {
  const COGNITO_ENV = {
    IDENTITY_PROVIDER: "cognito",
    COGNITO_ISSUER: "https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_abc/",
    COGNITO_DOMAIN: "https://tesserix-staff-dev.auth.ap-south-1.amazoncognito.com",
    COGNITO_CLIENT_ID: "cid",
    COGNITO_CLIENT_SECRET: "csecret",
    COGNITO_REDIRECT_URI: "http://localhost:3003/auth/callback",
  };

  beforeEach(() => {
    for (const [k, v] of Object.entries(COGNITO_ENV)) vi.stubEnv(k, v);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("builds a managed-login authorize URL with code flow, state and nonce", () => {
    const url = new URL(
      buildAuthorizationUrl(getOidcConfig(), { state: "s", nonce: "n" }),
    );
    expect(url.origin + url.pathname).toBe(
      `${COGNITO_ENV.COGNITO_DOMAIN}/oauth2/authorize`,
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "cid",
      redirect_uri: COGNITO_ENV.COGNITO_REDIRECT_URI,
      response_type: "code",
      scope: "openid email profile",
      state: "s",
      nonce: "n",
    });
  });

  it("strips the issuer's trailing slash", () => {
    expect(getOidcConfig().issuer).toBe(
      "https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_abc",
    );
  });

  it("exchanges the code at the Cognito token endpoint with Basic auth", async () => {
    const fetchMock = vi.fn(async () => Response.json({ id_token: "i" }));
    vi.stubGlobal("fetch", fetchMock);

    await exchangeCode(getOidcConfig(), "the-code");

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${COGNITO_ENV.COGNITO_DOMAIN}/oauth2/token`);
    expect((init.headers as Record<string, string>).authorization).toBe(
      `Basic ${Buffer.from("cid:csecret").toString("base64")}`,
    );
    expect((init.body as URLSearchParams).get("code")).toBe("the-code");
  });

  it("refreshes at the Cognito token endpoint", async () => {
    const fetchMock = vi.fn(async () => Response.json({ access_token: "a" }));
    vi.stubGlobal("fetch", fetchMock);

    await refreshAccessToken(getOidcConfig(), "rt");

    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe(
      `${COGNITO_ENV.COGNITO_DOMAIN}/oauth2/token`,
    );
  });

  it("throws RefreshRefusedError when Cognito refuses the grant (disabled, revoked, expired)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ error: "invalid_grant" }, { status: 400 })),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(refreshAccessToken(getOidcConfig(), "rt")).rejects.toThrow(RefreshRefusedError);
  });

  it("still returns null for a Cognito fault that is not a refusal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ error: "invalid_client" }, { status: 400 })),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(refreshAccessToken(getOidcConfig(), "rt")).resolves.toBeNull();
  });

  it("revokes the refresh token and builds the hosted logout URL", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const config = getOidcConfig();

    await revokeRefreshToken(config, "rt");

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${COGNITO_ENV.COGNITO_DOMAIN}/oauth2/revoke`);
    expect((init.body as URLSearchParams).get("token")).toBe("rt");
    expect(cognitoLogoutUrl(config, "http://localhost:3003")).toBe(
      `${COGNITO_ENV.COGNITO_DOMAIN}/logout?client_id=cid&logout_uri=http%3A%2F%2Flocalhost%3A3003%2Flogin`,
    );
  });

  it("logs a rejected revocation and does not throw", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 400 })));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(revokeRefreshToken(getOidcConfig(), "rt")).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining("status=400"));
  });

  it("leaves Zitadel selected when IDENTITY_PROVIDER is unset", () => {
    vi.stubEnv("IDENTITY_PROVIDER", "");
    expect(identityProvider()).toBe("zitadel");
  });
});

describe("refreshAccessToken under Zitadel", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps returning null on invalid_grant (no session-ending signal)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ error: "invalid_grant" }, { status: 400 })),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(refreshAccessToken(CONFIG, "rt")).resolves.toBeNull();
  });
});
