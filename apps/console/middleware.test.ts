import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tesserix/platform-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tesserix/platform-auth")>()),
  verifySession: vi.fn(),
}));

const ssm = vi.hoisted(() => ({ ensureSsmEnv: vi.fn() }));
vi.mock("@tesserix/aws-runtime/ssm-env", () => ssm);

const live = vi.hoisted(() => ({ checkOperatorCapabilityLive: vi.fn() }));
vi.mock("./lib/auth/operator", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/auth/operator")>()),
  checkOperatorCapabilityLive: live.checkOperatorCapabilityLive,
}));

import { CapabilityError, verifySession } from "@tesserix/platform-auth";
import { SessionEndedError } from "./lib/auth/operator";
import { config, middleware } from "./middleware";
import { CONSOLE_PATHNAME_HEADER } from "./lib/auth/console-pathname";

/**
 * The `MACHINE_AUTH_PATHS` exemption in `middleware.ts` — a deliberate hole
 * in the console's global session gate, opened for `/api/v1/plan-catalog` so
 * it can do its own Zitadel-machine-token auth instead. This suite is
 * scoped to that hole, not a general middleware suite: what bypasses the
 * session check, what does not, and that CSRF is still evaluated first.
 *
 * `evaluateCsrf` and `bearerToken`/`sessionCookieName` are left REAL (only
 * `verifySession` is mocked) — the CSRF property below depends on the actual
 * origin-checking logic actually running, not a stub that always says
 * "not blocked".
 */

function req(
  url: string,
  init: { method?: string; headers?: Record<string, string> } = {},
): NextRequest {
  return new NextRequest(url, init);
}

const BASE = "https://console.tesserix.app";

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(verifySession).mockResolvedValue(null);
});

describe("both allowlisted forms bypass the session check", () => {
  it("lets an unauthenticated request through to the route for the bare path", async () => {
    const res = await middleware(req(`${BASE}/api/v1/plan-catalog?mode=test`));

    // NextResponse.next() carries no synthetic status of its own (200 is the
    // default for a pass-through) and, crucially, never called verifySession.
    expect(verifySession).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
  });

  it("lets an unauthenticated request through for the trailing-slash form too", async () => {
    // Established empirically: `NextRequest`'s own `nextUrl.pathname` keeps a
    // trailing slash exactly as given (no `trailingSlash` config here, and
    // any fold-together redirect is applied by the router, which runs AFTER
    // middleware) — so a client that appends one must not fall through to
    // the session-cookie branch.
    const res = await middleware(req(`${BASE}/api/v1/plan-catalog/?mode=test`));

    expect(verifySession).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
  });
});

describe("a path that merely starts with the prefix is NOT exempt", () => {
  it("still requires a session for a hypothetical sub-resource", async () => {
    const res = await middleware(req(`${BASE}/api/v1/plan-catalog/admin`));

    // No session cookie/bearer present, so this must fall through to the
    // session gate and be refused — proving the allowlist is exact-match,
    // not a subtree match reintroduced by the trailing-slash fix.
    expect(verifySession).not.toHaveBeenCalled(); // no token to verify at all
    expect(res.status).toBe(401);
  });

  it("still requires a session for the dot-segment smuggling shape", async () => {
    const res = await middleware(
      req(`${BASE}/api/v1/plan-catalog/..%2fadmin`),
    );

    expect(res.status).toBe(401);
  });
});

describe("a different API path still requires a session", () => {
  it("refuses an unauthenticated request to an unrelated route", async () => {
    const res = await middleware(req(`${BASE}/api/notifications`));

    expect(res.status).toBe(401);
  });
});

describe("CSRF is still evaluated before the exemption is consulted", () => {
  it("blocks a mutating request to the exempt path with a mismatched Origin", async () => {
    const res = await middleware(
      req(`${BASE}/api/v1/plan-catalog`, {
        method: "POST",
        headers: { origin: "https://evil.example.com" },
      }),
    );

    // CSRF's own check runs before `isMachineAuthPath` in `middleware()`, so
    // a mutating cross-origin request to the exempt path is refused by CSRF
    // — the exemption only ever widens who reaches the ROUTE's own auth, it
    // does not opt the path out of CSRF.
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("CSRF");
  });

  it("does not block a same-origin GET to the exempt path", async () => {
    const res = await middleware(
      req(`${BASE}/api/v1/plan-catalog?mode=test`, { method: "GET" }),
    );

    // GET is never CSRF-mutating, so this reaches the exemption and passes.
    expect(res.status).toBe(200);
  });
});

/**
 * The pathname handed to the console's capability gate (#262).
 *
 * `middleware.ts` is the only place in the console that holds an un-decoded
 * path, so it is where percent-encoding has to be normalised away — see
 * `lib/auth/console-pathname.ts`. This asserts the wiring: that the header the
 * layout reads carries the NORMALISED path, not `nextUrl.pathname`. What that
 * normalisation must and must not do is `console-pathname.test.ts`.
 */
describe("the forwarded pathname header is normalised", () => {
  function forwardedPathname(res: Response): string | null {
    // `NextResponse.next({ request: { headers } })` does not mutate the
    // request object the test holds; it encodes the overrides onto the
    // RESPONSE as `x-middleware-request-<name>`, which the Next server then
    // replays onto the incoming request. That indirection is why this is read
    // off the response rather than off `req`.
    return res.headers.get(`x-middleware-request-${CONSOLE_PATHNAME_HEADER}`);
  }

  beforeEach(() => {
    vi.mocked(verifySession).mockResolvedValue({
      sub: "op-1",
      email: "ops@tesserix.app",
      roles: ["platform"],
    } as never);
  });

  function authed(path: string) {
    return req(`${BASE}${path}`, { headers: { authorization: "Bearer session-jwe" } });
  }

  it("forwards a plain path unchanged", async () => {
    const res = await middleware(authed("/mark8ly/tenants"));

    expect(forwardedPathname(res)).toBe("/mark8ly/tenants");
  });

  it("forwards the decoded path for an encoded one", async () => {
    // The bypass: `nextUrl.pathname` keeps `%6D`, `capabilityForPath` matches
    // route paths literally and so found nothing, and the request rendered on
    // the entry capability while `[product]` decoded the same segment to
    // `mark8ly`.
    const res = await middleware(authed("/%6Dark8ly/%74enants"));

    expect(forwardedPathname(res)).toBe("/mark8ly/tenants");
  });

  it("forwards a segment it cannot decode exactly as it arrived", async () => {
    const res = await middleware(authed("/%6Dark8ly/tenants%2Fx"));

    expect(forwardedPathname(res)).toBe("/mark8ly/tenants%2Fx");
  });
});

/**
 * The structural guard, added after `/api/v1/promo-catalog` shipped without
 * its allowlist entries (#542).
 *
 * The `plan-catalog` suite above names that route in every assertion, so it
 * stayed green while a second machine route was unreachable in production.
 * Nothing else could catch it either: the route's own tests call the handler
 * directly, and `next build` renders middleware and routes as separate
 * things. The gap was visible only by probing the deployed console with a
 * real token — and even then the symptom lies, because `unauthorized()`
 * returns the SAME `{"error":"Unauthorized"}` 401 for a route missing from
 * the allowlist as for a route that does not exist at all.
 *
 * So this enumerates the directory rather than naming routes: every
 * `app/api/v1/<name>/route.ts` is a machine endpoint by construction — the
 * `/api/v1` prefix is what mark8ly's service user calls — and each must
 * bypass the session gate in both its bare and trailing-slash forms.
 *
 * A future `/api/v1` route that is genuinely session-authenticated would
 * fail here. That is the right default: this list is a deliberate hole in
 * the console's global auth gate, and an exception belongs in code as an
 * explicit entry rather than opening by accident.
 */
describe("every /api/v1 route is allowlisted, in both forms", () => {
  const V1_DIR = path.join(__dirname, "app", "api", "v1");
  const routes = fs
    .readdirSync(V1_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .filter((entry) => fs.existsSync(path.join(V1_DIR, entry.name, "route.ts")))
    .map((entry) => entry.name);

  beforeEach(() => {
    vi.mocked(verifySession).mockResolvedValue(null);
  });

  it("finds the routes it is meant to be guarding", () => {
    // Guards the guard: a rename of `app/api/v1` would make every assertion
    // below vacuous, and an empty list passing silently is exactly the
    // failure shape this block exists to close.
    expect(routes.length).toBeGreaterThan(0);
    expect(routes).toContain("plan-catalog");
  });

  it.each(routes)("lets an unauthenticated request through to /api/v1/%s", async (name) => {
    const res = await middleware(req(`${BASE}/api/v1/${name}?mode=test`));

    expect(verifySession).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
  });

  it.each(routes)("lets it through for /api/v1/%s/ too", async (name) => {
    const res = await middleware(req(`${BASE}/api/v1/${name}/?mode=test`));

    expect(verifySession).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
  });
});

/**
 * The scrape exemption (tesserix-home#579).
 *
 * `/api/internal/metrics` is read by PROMETHEUS, which holds no console
 * session and cannot mint one — so without an entry in the middleware's
 * allowlist the route never runs and every scrape is a 401 that reads, from
 * Prometheus's side, exactly like a route that does not exist. This is a
 * second deliberate hole in the session gate and it is narrower than
 * MACHINE_AUTH_PATHS: those routes authenticate their caller themselves,
 * while this one does not authenticate at all. What protects it is the
 * console's NetworkPolicy (ingress from `monitoring` and `istio-system` only)
 * and the fact that its whole output is counts and timestamps.
 *
 * Exact-match, both forms, for the identical reasons MACHINE_AUTH_PATHS is —
 * see that constant's comment.
 */
describe("the metrics scrape path", () => {
  it("lets an unauthenticated GET through, in both path forms", async () => {
    for (const path of ["/api/internal/metrics", "/api/internal/metrics/"]) {
      const res = await middleware(req(`${BASE}${path}`));
      expect(res.status, path).toBe(200);
    }
  });

  it("does not exempt anything else under /api/internal", async () => {
    // The parity-check route lives next door and is operator-triggered. A
    // prefix match here would open it to anyone who can reach the pod.
    const res = await middleware(req(`${BASE}/api/internal/parity-check`));
    expect(res.status).toBe(401);
  });

  it("does not exempt a path that merely starts with the literal", async () => {
    const res = await middleware(req(`${BASE}/api/internal/metrics/../parity-check`));
    expect(res.status).toBe(401);
  });
});

describe("an anonymous page request is sent to sign in", () => {
  it("goes to the console's own /login form under Cognito", async () => {
    vi.stubEnv("IDENTITY_PROVIDER", "cognito");
    const res = await middleware(req(`${BASE}/platform/crm?tab=leads`));
    vi.unstubAllEnvs();
    const location = new URL(res.headers.get("location") ?? "");
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("returnTo")).toBe("/platform/crm?tab=leads");
  });
});

describe("on AWS (SSM_ENV set)", () => {
  it("loads the secrets before verifying a session, and fails closed when it cannot", async () => {
    vi.stubEnv("SSM_ENV", "SESSION_ENCRYPT_KEY=/tesserix-platform/production/console/session-encrypt-key");
    ssm.ensureSsmEnv.mockRejectedValueOnce(new Error("ssm-env: /x: 400"));
    await expect(middleware(req(`${BASE}/platform/crm`))).rejects.toThrow("ssm-env");
    expect(verifySession).not.toHaveBeenCalled();

    ssm.ensureSsmEnv.mockResolvedValueOnce(undefined);
    await middleware(req(`${BASE}/platform/crm`));
    expect(verifySession).not.toHaveBeenCalled(); // no cookie: redirected before verification
    expect(ssm.ensureSsmEnv).toHaveBeenCalledTimes(2);
    vi.unstubAllEnvs();
  });
});

// Soft navigations (App Router RSC fetches) re-render only the changed segment,
// so the (console) layout's live capability gate does not run on them. The
// middleware gates them; a refusal answers 404, which the client router turns
// into a full page load where the layout signs out or answers not-found.
describe("soft navigations get the live capability gate", () => {
  beforeEach(() => {
    vi.stubEnv("IDENTITY_PROVIDER", "cognito");
    vi.mocked(verifySession).mockResolvedValue({
      sub: "op-1",
      email: "ops@tesserix.app",
      sid: "sid-1",
      roles: ["read", "crm"],
    } as never);
    return () => vi.unstubAllEnvs();
  });

  const soft = (path: string) =>
    req(`${BASE}${path}`, { headers: { authorization: "Bearer session-jwe", rsc: "1" } });

  it("answers 404 when the live check refuses the surface", async () => {
    live.checkOperatorCapabilityLive.mockRejectedValue(new CapabilityError("support"));
    const res = await middleware(soft("/platform/tickets"));
    expect(res.status).toBe(404);
    expect(live.checkOperatorCapabilityLive).toHaveBeenCalledWith(
      expect.objectContaining({ sub: "op-1" }),
      "support",
    );
  });

  it("answers 404 when Cognito has ended the session", async () => {
    live.checkOperatorCapabilityLive.mockRejectedValue(new SessionEndedError("crm"));
    expect((await middleware(soft("/platform/crm"))).status).toBe(404);
  });

  it("answers 404 when the check fails unexpectedly, leaving the layout to decide", async () => {
    live.checkOperatorCapabilityLive.mockRejectedValue(new Error("db down"));
    expect((await middleware(soft("/platform/crm"))).status).toBe(404);
  });

  it("lets an allowed soft navigation through", async () => {
    live.checkOperatorCapabilityLive.mockResolvedValue(undefined);
    const res = await middleware(soft("/platform/crm"));
    expect(res.status).toBe(200);
    expect(live.checkOperatorCapabilityLive).toHaveBeenCalledWith(expect.anything(), "crm");
  });

  it("leaves a full page load to the layout gate", async () => {
    await middleware(req(`${BASE}/platform/crm`, { headers: { authorization: "Bearer session-jwe" } }));
    expect(live.checkOperatorCapabilityLive).not.toHaveBeenCalled();
  });
});

// The CRM connector authenticates by its own key (lib/crm-keys), never by a
// session, so the session gate must let it through to the route in both forms.
describe("the CRM connector path", () => {
  it.each(["/api/mcp", "/api/mcp/"])("reaches the route without a session: %s", async (pathname) => {
    const res = await middleware(req(`${BASE}${pathname}`, { method: "POST" }));
    expect(verifySession).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
  });
});

// OAuth discovery for the CRM connector is fetched by Claude with no session.
describe("the OAuth discovery documents", () => {
  it.each([
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/api/mcp",
    "/.well-known/oauth-authorization-server",
  ])("are public: %s", async (pathname) => {
    const res = await middleware(req(`${BASE}${pathname}`));
    expect(verifySession).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
  });
});

describe("the matcher lets the brand icons load without a session", () => {
  const matches = (path: string) =>
    unstable_doesMiddlewareMatch({ config, url: `${BASE}${path}` });

  it("skips the favicon and the app-dir icons, so the login tab shows them", () => {
    for (const path of ["/favicon.ico", "/icon.svg", "/apple-icon.png"]) {
      expect(matches(path), path).toBe(false);
    }
  });

  it("still guards pages whose names merely start like an icon", () => {
    expect(matches("/icons")).toBe(true);
    expect(matches("/platform/costs")).toBe(true);
  });
});
