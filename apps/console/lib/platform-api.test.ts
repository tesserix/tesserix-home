import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PlatformApiError,
  deadLetterOutbox,
  fetchEmailSends,
  fetchOutbox,
  requeueOutbox,
  requeueOutboxMany,
  fetchOnboardingFunnel,
  fetchOnboardingSessions,
  fetchPlatformSources,
  fetchProductEntities,
  fetchProductKpis,
  fetchEstateSubscriptions,
  fetchEstateTrials,
  fetchTenantUsage,
  fetchProductEntitlements,
  fetchStorePurgePreview,
  fetchLifecycleReasonCodes,
  postStorePurge,
  ticketsQuery,
} from "./platform-api";
// Named explicitly — see the helper's own doc comment (#421). Every fixture
// below that stands in for a paged platform-api response uses one of these
// rather than a bare object literal, so the shape it asserts is a deliberate
// choice, not a guess that happens to match the parser under test.
import {
  DEFAULT_TRIAL_WINDOW_DAYS,
  MAX_TRIAL_WINDOW_DAYS,
  TRIAL_STATUS_TRIALING,
  trialQueryFor,
} from "./trial-scope";
import {
  paginationCursorMeta,
  paginationInsideData,
} from "./test-support/pagination-envelope";

/**
 * Every `fetch` stub in this file goes through here, and the reason is #544 /
 * #394.
 *
 * `vi.unstubAllGlobals()` below restores `globalThis`, but it does not isolate
 * tests. Nothing in this file can abort an in-flight `platformCall`, so a test
 * the runner abandons on timeout leaves a live continuation. When that
 * continuation resumes it reads `globalThis.fetch` — which by then is the
 * *next* test's stub — and pushes a stray URL into that test's `seen[]`, or
 * drains the single `Response` a `mockResolvedValue` stub hands to every
 * caller. The neighbour then fails on evidence that belongs to its predecessor.
 *
 * That is #394 verbatim: "composes the queue from two resources when it is set"
 * times out, and "does not narrow the summary when the listing is filtered"
 * then fails because `seen.find(u => u.includes("/v1/tickets?"))` returned the
 * unfiltered `/v1/tickets?limit=200` the timed-out test had queued.
 *
 * Two things are done about it here, and neither is a cure:
 *
 * 1. **Attribution of the caller.** Each test runs in its own
 *    `AsyncLocalStorage` scope, and an abandoned continuation keeps the scope it
 *    was created in even when it resumes inside a later test. So the stub can
 *    tell a stale caller from a legitimate one — which nothing else can, because
 *    the stale call reaches the *current* stub and is otherwise identical to a
 *    real one. A stale call is recorded and NOT forwarded, so it cannot corrupt
 *    the running test, and it is handed a promise that never settles: it belongs
 *    to a test that no longer exists, and rejecting it would only produce an
 *    unhandled rejection attributed to nobody.
 * 2. **An in-flight count.** A test that ends with requests still outstanding
 *    fails saying so. This is NOT what names the culprit in the known case and
 *    must not be read as co-equal with (1): measured against the #394 ordering
 *    it fires **zero** times, because that culprit is abandoned at
 *    `await import("./platform-api")` — *before* it issues its request — so
 *    there is nothing in flight to count. It encodes a different invariant (no
 *    test may end mid-request) and catches the abandoned-mid-flight shape only.
 *
 * This DIAGNOSES; it does not prevent the class. A leaked continuation that
 * resumes before the next test installs its stub still reaches the real
 * `fetch`, and a test can still be abandoned mid-flight. Prevention needs a
 * cancellation path — an `AbortSignal` threaded through `platformCall` that a
 * test can fire in teardown. #544 carries that.
 *
 * A poisoned `fetch` installed in `afterEach` was tried first and does NOT
 * work: the leaked call lands after the next test has installed its own stub,
 * so the poison is already gone. Measured — it was called zero times against a
 * reproduction of the real ordering.
 */
type TestScope = {
  name: string;
  inFlight: number;
  leaks: { from: string; url: string }[];
};

const testScope = new AsyncLocalStorage<TestScope>();
let scope: TestScope | null = null;

beforeEach((ctx) => {
  scope = { name: ctx.task.name, inFlight: 0, leaks: [] };
  // `enterWith`, not `run`: a hook cannot wrap the test body in a callback, but
  // it can set the store on the async context the body inherits. Verified — the
  // stub reads the calling test's scope, and a leaked call reads its own.
  testScope.enterWith(scope);
});

/**
 * Installs `impl` as `globalThis.fetch` behind the guard above. Returns `impl`
 * unchanged, so a caller holding the `vi.fn()` still asserts on its own
 * `mock.calls`.
 */
function installFetchStub<T extends (...args: never[]) => unknown>(impl: T): T {
  const owner = scope;
  if (!owner) {
    // Unreachable today — all 34 call sites are inside `it()` bodies or helpers
    // called from them, so `beforeEach` has always run. Guarded anyway because
    // it is the one path that would fail silently: with no scope to record a
    // leak against, every call would be withheld and the test would hang to a
    // bare timeout carrying no explanation at all.
    throw new Error(
      "installFetchStub called outside a test scope — move the call inside `it()`.",
    );
  }
  vi.stubGlobal("fetch", (...args: never[]) => {
    const caller = testScope.getStore();
    if (caller !== owner) {
      // The stale caller's own scope names it, which is the whole point: a
      // leaked call is otherwise indistinguishable from a legitimate one.
      owner.leaks.push({ from: caller?.name ?? "(no test scope)", url: String(args[0]) });
      return new Promise(() => {});
    }
    owner.inFlight += 1;
    // Note: this wraps the stub's own promise, so `globalThis.fetch` returns a
    // promise that is not the mock's own and settles one microtask later.
    // Nothing in this file depends on either, but it is a real change at the
    // call boundary.
    return Promise.resolve(impl(...args)).finally(() => {
      owner.inFlight -= 1;
    });
  });
  return impl;
}

afterEach(() => {
  vi.unstubAllGlobals();
  const finished = scope;
  scope = null;
  if (!finished) {
    return;
  }
  if (finished.leaks.length > 0) {
    const culprits = [...new Set(finished.leaks.map((l) => l.from))];
    throw new Error(
      `#544: ${finished.leaks.length} request(s) left behind by ${culprits.map((c) => `"${c}"`).join(", ")} ` +
        `reached "${finished.name}"'s fetch stub. They were withheld, so this test's ` +
        `assertions are uncorrupted — the fault is in the named test(s), not this one. ` +
        `URLs: ${finished.leaks.map((l) => l.url).join(", ")}`,
    );
  }
  if (finished.inFlight > 0) {
    throw new Error(
      `#544: "${finished.name}" ended with ${finished.inFlight} request(s) still in flight. ` +
        `They will resume inside a later test and corrupt it. If this test also timed out, ` +
        `that is the cause and this is the culprit.`,
    );
  }
});

describe("ticketsQuery", () => {
  it("uses apps/web's param names verbatim", () => {
    expect(ticketsQuery({ product: "homechef" })).toBe("product=homechef");
  });

  it("is empty for no filters", () => {
    expect(ticketsQuery({})).toBe("");
  });
});

// ---- the platform API path (#269) --------------------------------------
//
// The console speaks two backends while both exist: `apps/web` when
// PLATFORM_API_ORIGIN is unset — the deployed state today — and the Go tickets
// module when it is set. These cover the switch itself, because the failure it
// guards against is silent: a console that quietly went on reading the old
// endpoint would pass every other test in this file.

const PLATFORM_ORIGIN = "http://platform-api.platform.svc.cluster.local";

// Hoisted, so the mock is in place before `./platform-api` is imported in any
// order. A per-test `vi.doMock` was tried first and applied inconsistently —
// the real module then ran and called next/headers' `cookies()` outside a
// request scope, which failed for a reason unrelated to what was under test.
const tokenState = vi.hoisted(() => ({
  value: null as string | null,
  /** The store could not answer at all — no encryption key, no database, a read
   *  that threw. Distinct from `value: null`, which is a session that simply
   *  has no row, and the two must NOT produce the same error. */
  storeUnavailable: false,
}));

// Mocked at the PACKAGE boundary rather than on lib/auth/platform-token, so
// `getPlatformApiToken` itself runs for real. Mocking the local module instead
// left the real one loaded, and it called next/headers' `cookies()` outside a
// request scope, failing for a reason unrelated to the test.
//
// The session carries a `sid` and NOT an access token: the tokens live in
// `operator_api_tokens` now, and `getPlatformApiToken` deliberately does not
// fall back to the cookie claims. A session with no `sid` is the "no token at
// all" case these tests use for the refusal path.
vi.mock("@tesserix/platform-auth", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getCurrentSession: async () =>
    tokenState.value === null && !tokenState.storeUnavailable
      ? { sub: "operator-1", email: "operator@tesserix.test" }
      : {
          sub: "operator-1",
          email: "operator@tesserix.test",
          sid: "sid-1",
          exp: Math.floor(Date.now() / 1000) + 7 * 24 * 3600,
        },
}));

// The store, doubled at its own boundary so no database is needed. The expiry
// is an hour out, so these exercise the transport rather than the renewal path
// — which has its own coverage in lib/auth/platform-token.test.ts.
vi.mock("./auth/operator-token-store", () => {
  const record = () => {
    if (tokenState.storeUnavailable) {
      return { outcome: "unavailable" as const, tokens: null };
    }
    if (tokenState.value === null) {
      return { outcome: "absent" as const, tokens: null };
    }
    return {
      outcome: "ok" as const,
      tokens: {
        accessToken: tokenState.value,
        accessExpiresAt: new Date(Date.now() + 3_600_000),
        refreshToken: null,
      },
    };
  };
  return {
    readTokenRecord: async () => record(),
    readTokens: async () => record().tokens,
    saveTokens: async () => {},
  };
});

/** Stub the token so these test the transport, not the session. */
function withToken(token: string | null) {
  tokenState.value = token;
  tokenState.storeUnavailable = false;
}

/** The store itself cannot answer — the misconfigured-deployment and
 *  database-blip shapes, which no amount of signing in again fixes. */
function withUnavailableStore() {
  tokenState.value = null;
  tokenState.storeUnavailable = true;
}

/** go-shared's StandardResponse, which is what the module answers with. */
function envelope(data: unknown, meta?: unknown) {
  return {
    success: true,
    data,
    ...(meta ? { meta } : {}),
    timestamp: "2026-08-19T07:00:00Z",
    request_id: "test-1",
  };
}

const MODULE_TICKET = {
  id: "3f2a1c94-0000-4000-8000-000000000001",
  product_id: "mark8ly",
  tenant_id: "3f2a1c94-0000-4000-8000-0000000000aa",
  ticket_number: "M8-0001",
  subject: "Payouts delayed again",
  description: "Third week running.",
  status: "open",
  priority: "urgent",
  submitted_by_name: "Amber Rowe",
  submitted_by_email: "amber@amber.test",
  resolved_at: null,
  created_at: "2026-08-19T06:00:00Z",
  updated_at: "2026-08-19T06:30:00Z",
};

const MODULE_SUMMARY = {
  open: 3,
  in_progress: 1,
  resolved_this_week: 1,
  urgent_open: 1,
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.doUnmock("./auth/platform-token");
});

describe("tickets and audit go through platform-api only", () => {
  it("never mentions the retired admin origin", () => {
    const source = readFileSync(join(__dirname, "platform-api.ts"), "utf8");
    expect(source).not.toContain("WEB_INTERNAL_ORIGIN");
    expect(source).not.toContain("/api/" + "admin/");
  });

  async function stubOk(status = 200) {
    vi.stubEnv("PLATFORM_API_ORIGIN", PLATFORM_ORIGIN);
    withToken("access-token-1");
    const calls: { url: string; init: RequestInit }[] = [];
    installFetchStub(async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(
        JSON.stringify(envelope({ ticket: MODULE_TICKET, replies: [], reply: {} })),
        { status },
      );
    });
    return { calls, mod: await import("./platform-api") };
  }

  it("fetchTicketDetail GETs /v1/tickets/{id}", async () => {
    const { calls, mod } = await stubOk();
    await mod.fetchTicketDetail(MODULE_TICKET.id, "cookie=1");
    expect(calls[0].url).toBe(`${PLATFORM_ORIGIN}/v1/tickets/${MODULE_TICKET.id}`);
    expect(calls[0].init.method).toBeUndefined();
  });

  it("postTicketReply POSTs the body to /v1/tickets/{id}/replies", async () => {
    const { calls, mod } = await stubOk(201);
    await mod.postTicketReply(MODULE_TICKET.id, { content: "On it." }, "cookie=1");
    expect(calls[0].url).toBe(`${PLATFORM_ORIGIN}/v1/tickets/${MODULE_TICKET.id}/replies`);
    expect(calls[0].init.method).toBe("POST");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ content: "On it." });
  });

  it("patchTicketStatus PATCHes /v1/tickets/{id}", async () => {
    const { calls, mod } = await stubOk();
    await mod.patchTicketStatus(MODULE_TICKET.id, "resolved", "cookie=1");
    expect(calls[0].url).toBe(`${PLATFORM_ORIGIN}/v1/tickets/${MODULE_TICKET.id}`);
    expect(calls[0].init.method).toBe("PATCH");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ status: "resolved" });
  });

  it("fetchTickets sends the filters to /v1/tickets", async () => {
    const { calls, mod } = await stubOk();
    await mod.fetchTickets("cookie=1", { status: "open", product: "mark8ly" }).catch(() => {});
    const listing = new URL(calls.find((c) => c.url.includes("/v1/tickets?"))!.url);
    expect(listing.searchParams.get("status")).toBe("open");
    expect(listing.searchParams.get("product")).toBe("mark8ly");
  });

  it("a 500 from platform-api throws PlatformApiError from every ticket call", async () => {
    vi.stubEnv("PLATFORM_API_ORIGIN", PLATFORM_ORIGIN);
    withToken("access-token-1");
    installFetchStub(async () => new Response("", { status: 500 }));
    const mod = await import("./platform-api");
    const id = MODULE_TICKET.id;
    for (const call of [
      () => mod.fetchTickets("c=1"),
      () => mod.fetchTicketDetail(id, "c=1"),
      () => mod.postTicketReply(id, { content: "x" }, "c=1"),
      () => mod.patchTicketStatus(id, "resolved", "c=1"),
      () => mod.fetchEstateAuditLog("c=1", "all"),
    ]) {
      await expect(call()).rejects.toMatchObject({ name: "PlatformApiError", status: 500 });
    }
  });

  it("without PLATFORM_API_ORIGIN the reads fail as PlatformApiError, never fetch", async () => {
    vi.stubEnv("PLATFORM_API_ORIGIN", "");
    const fetchMock = vi.fn();
    installFetchStub(fetchMock);
    const mod = await import("./platform-api");
    await expect(mod.fetchTickets("c=1")).rejects.toMatchObject({ name: "PlatformApiError" });
    await expect(mod.fetchTicketDetail("x", "c=1")).rejects.toMatchObject({
      name: "PlatformApiError",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("composes the queue from two resources when it is set", async () => {
    // #269's answer in one assertion: the API serves domain resources and the
    // console does the screen composition. Two requests, not one.
    vi.stubEnv("PLATFORM_API_ORIGIN", PLATFORM_ORIGIN);
    withToken("access-token-1");
    const seen: string[] = [];
    installFetchStub(async (url: string) => {
      seen.push(String(url));
      const body = String(url).includes("/summary")
        ? envelope({ summary: MODULE_SUMMARY })
        : envelope({ tickets: [MODULE_TICKET] });
      return new Response(JSON.stringify(body), { status: 200 });
    });

    const mod = await import("./platform-api");
    const page = await mod.fetchTickets("cookie=1");

    expect(seen.some((u) => u.includes("/v1/tickets?"))).toBe(true);
    expect(seen.some((u) => u.includes("/v1/tickets/summary"))).toBe(true);
    expect(seen.every((u) => u.startsWith(PLATFORM_ORIGIN))).toBe(true);
    expect(page.rows).toHaveLength(1);
    expect(page.rows[0].ticketNumber).toBe("M8-0001");
    // snake_case on the wire, camelCase in the console.
    expect(page.summary).toEqual({
      open: 3,
      inProgress: 1,
      resolvedThisWeek: 1,
      urgentOpen: 1,
    });
  });

  it("does not narrow the summary when the listing is filtered", async () => {
    // The property the split exists to preserve: the headline numbers are a
    // property of the QUEUE, so they must not move as an operator narrows the
    // list. The API offers no way to filter the summary; this asserts the
    // console does not invent one.
    vi.stubEnv("PLATFORM_API_ORIGIN", PLATFORM_ORIGIN);
    withToken("access-token-1");
    const seen: string[] = [];
    installFetchStub(async (url: string) => {
      seen.push(String(url));
      const body = String(url).includes("/summary")
        ? envelope({ summary: MODULE_SUMMARY })
        : envelope({ tickets: [] });
      return new Response(JSON.stringify(body), { status: 200 });
    });

    const mod = await import("./platform-api");
    await mod.fetchTickets("cookie=1", { status: "open", priority: "urgent" });

    const listing = seen.find((u) => u.includes("/v1/tickets?"))!;
    const summary = seen.find((u) => u.includes("/summary"))!;
    expect(listing).toContain("status=open");
    expect(listing).toContain("priority=urgent");
    expect(summary).not.toContain("status");
    expect(summary).not.toContain("priority");
  });

  it("sends the operator's bearer token, never a cookie", async () => {
    // The platform API takes a Zitadel token (ADR-003 D8). Replaying the
    // console's own session cookie would be meaningless to it — tx_session is
    // a JWE it cannot read and was deliberately not taught to.
    vi.stubEnv("PLATFORM_API_ORIGIN", PLATFORM_ORIGIN);
    withToken("access-token-1");
    let headers: Record<string, string> = {};
    installFetchStub(async (url: string, init: RequestInit) => {
      headers = { ...(init.headers as Record<string, string>) };
      return new Response(JSON.stringify(envelope({ ticket: MODULE_TICKET, replies: [] })), {
        status: 200,
      });
    });

    const mod = await import("./platform-api");
    await mod.fetchTicketDetail(MODULE_TICKET.id, "tx_session=secret");

    expect(headers.authorization).toBe("Bearer access-token-1");
    expect(JSON.stringify(headers)).not.toContain("tx_session");
  });

  it("under PLATFORM_API_SIGV4 signs the call and sends the operator token as x-operator-token", async () => {
    vi.stubEnv("PLATFORM_API_ORIGIN", PLATFORM_ORIGIN);
    vi.stubEnv("PLATFORM_API_SIGV4", "true");
    vi.stubEnv("AWS_REGION", "ap-south-1");
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDEXAMPLE");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "secret");
    vi.stubEnv("AWS_SESSION_TOKEN", "role-session");
    withToken("access-token-1");
    let headers: Record<string, string> = {};
    installFetchStub(async (_url: string, init: RequestInit) => {
      headers = { ...(init.headers as Record<string, string>) };
      return new Response(JSON.stringify(envelope({ ticket: MODULE_TICKET, replies: [] })), {
        status: 200,
      });
    });

    const mod = await import("./platform-api");
    await mod.fetchTicketDetail(MODULE_TICKET.id, "tx_session=secret");

    expect(headers["x-operator-token"]).toBe("access-token-1");
    expect(headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/ap-south-1\/lambda\//);
    expect(headers["x-amz-date"]).toBeTruthy();
    expect(headers["x-amz-security-token"]).toBe("role-session");
    expect(JSON.stringify(headers)).not.toContain("Bearer");
  });

  it("under PLATFORM_API_SIGV4 refuses a body it cannot hash into the signature", async () => {
    vi.stubEnv("PLATFORM_API_ORIGIN", PLATFORM_ORIGIN);
    vi.stubEnv("PLATFORM_API_SIGV4", "true");
    withToken("access-token-1");
    installFetchStub(async () => {
      throw new Error("no request should have been made");
    });

    const mod = await import("./platform-api");
    const body = new URLSearchParams({ a: "1" });
    await expect(mod.platformRequestWithMeta("t", "/v1/x", { method: "POST", body })).rejects.toThrow(
      /a signed request needs a string body/,
    );
  });

  it("refuses to call the API when the session carries no token", async () => {
    // Rather than sending it unauthenticated and surfacing a 401 with nothing
    // an operator can act on. This is the state of every session today.
    vi.stubEnv("PLATFORM_API_ORIGIN", PLATFORM_ORIGIN);
    withToken(null);
    installFetchStub(async () => {
      throw new Error("no request should have been made");
    });

    const mod = await import("./platform-api");
    // Asserted on the message, not `toThrow(PlatformApiError)`: these tests
    // re-import the module after vi.resetModules(), so the class the fresh
    // module throws is a different identity from the one imported at the top
    // of this file. The message is what an operator would see anyway.
    await expect(mod.fetchTickets("cookie=1")).rejects.toThrow(
      /carries no platform API access token/,
    );
  });

  it("parses the module's detail payload with the existing parser", async () => {
    // The envelope is stripped by the transport; what is left is
    // `{ticket, replies}` — the shape parseTicketDetail already reads. This is
    // the equivalence #271 asks for, asserted from the console's side.
    vi.stubEnv("PLATFORM_API_ORIGIN", PLATFORM_ORIGIN);
    withToken("access-token-1");
    installFetchStub(async () =>
      new Response(
        JSON.stringify(
          envelope({
            ticket: MODULE_TICKET,
            replies: [
              {
                id: "r-1",
                ticket_id: MODULE_TICKET.id,
                author_type: "platform_admin",
                author_name: "Operator",
                author_email: "op@tesserix.test",
                content: "On it.",
                created_at: "2026-08-19T07:00:00Z",
              },
            ],
          }),
        ),
        { status: 200 },
      ),
    );

    const mod = await import("./platform-api");
    const detail = await mod.fetchTicketDetail(MODULE_TICKET.id, "cookie=1");

    expect(detail.ticket.ticketNumber).toBe("M8-0001");
    expect(detail.ticket.resolvedAt).toBeNull();
    expect(detail.replies[0].authorType).toBe("platform_admin");
  });

  it("sends an idempotency key on every write", async () => {
    // A retried submission must land once. The API records the key in the same
    // transaction as the write, so a recorded key always corresponds to a
    // committed one.
    vi.stubEnv("PLATFORM_API_ORIGIN", PLATFORM_ORIGIN);
    withToken("access-token-1");
    const keys: string[] = [];
    installFetchStub(async (_url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      keys.push(headers["idempotency-key"]);
      return new Response(JSON.stringify(envelope({ reply: {}, ticket: MODULE_TICKET })), {
        status: 201,
      });
    });

    const mod = await import("./platform-api");
    await mod.postTicketReply(MODULE_TICKET.id, { content: "hi" }, "cookie=1");
    await mod.patchTicketStatus(MODULE_TICKET.id, "resolved", "cookie=1");

    expect(keys).toHaveLength(2);
    expect(keys.every((k) => typeof k === "string" && k.length > 0)).toBe(true);
    // Distinct per request: the key identifies the request the operator made,
    // so a genuine second reply must not be mistaken for a retry of the first.
    expect(new Set(keys).size).toBe(2);
  });

  it("surfaces the API's own error code rather than a bare status", async () => {
    // "no such ticket" and "you do not hold the capability this action
    // requires" are different things and the console renders them differently.
    vi.stubEnv("PLATFORM_API_ORIGIN", PLATFORM_ORIGIN);
    withToken("access-token-1");
    installFetchStub(async () =>
      new Response(
        JSON.stringify({
          success: false,
          error: { code: "FORBIDDEN", message: "you do not hold the capability this action requires" },
        }),
        { status: 403 },
      ),
    );

    const mod = await import("./platform-api");
    await expect(mod.fetchTickets("cookie=1")).rejects.toThrow(/FORBIDDEN/);
  });

  it("reads the audit log from the platform API when the origin is set", async () => {
    vi.stubEnv("PLATFORM_API_ORIGIN", PLATFORM_ORIGIN);
    withToken("access-token-1");
    const seen: string[] = [];
    installFetchStub(async (url: string) => {
      seen.push(String(url));
      return new Response(JSON.stringify(envelope({ entries: [], failures: [] })), {
        status: 200,
      });
    });

    const mod = await import("./platform-api");
    await mod.fetchEstateAuditLog("cookie=1", "all");

    expect(seen[0]).toContain("/v1/audit");
  });

  it("sends the product as ?source= and omits it for `all`", async () => {
    vi.stubEnv("PLATFORM_API_ORIGIN", PLATFORM_ORIGIN);
    withToken("access-token-1");
    const seen: string[] = [];
    installFetchStub(async (url: string) => {
      seen.push(String(url));
      return new Response(JSON.stringify(envelope({ entries: [], failures: [] })), {
        status: 200,
      });
    });

    const mod = await import("./platform-api");
    await mod.fetchEstateAuditLog("cookie=1", "mark8ly");
    await mod.fetchEstateAuditLog("cookie=1", "all");

    expect(seen[0]).toContain("source=mark8ly");
    expect(seen[1]).not.toContain("source=");
  });

  it("sends the same limit and window on the platform path as on the fallback", async () => {
    // The cutover's whole premise is that unsetting PLATFORM_API_ORIGIN is a
    // true rollback. An unbounded platform read asks every product for its
    // entire audit log, which the API truncates at 1 MiB mid-JSON and reports
    // as the generic "invalid response" — a different answer from the same
    // question, which is exactly what must not happen.
    const seen: string[] = [];
    const capture = async (url: string) => {
      seen.push(String(url));
      return new Response(JSON.stringify(envelope({ entries: [], failures: [] })), {
        status: 200,
      });
    };

    vi.stubEnv("PLATFORM_API_ORIGIN", PLATFORM_ORIGIN);
    withToken("access-token-1");
    installFetchStub(capture);
    const mod = await import("./platform-api");
    await mod.fetchEstateAuditLog("cookie=1", "mark8ly");

    expect(seen[0]).toContain(`limit=${mod.AUDIT_LIMIT}`);
    expect(seen[0]).toContain(`since_hours=${mod.AUDIT_SINCE_HOURS}`);
    // The filter still travels with them.
    expect(seen[0]).toContain("source=mark8ly");
  });

  it("surfaces a 400 from an unknown source as an error, not an empty log", async () => {
    // A typo'd source must not read as "nothing happened" — the API refuses
    // an unknown source with a 400, and that refusal has to reach the caller.
    vi.stubEnv("PLATFORM_API_ORIGIN", PLATFORM_ORIGIN);
    withToken("access-token-1");
    installFetchStub(async () =>
      new Response(
        JSON.stringify({
          success: false,
          error: { code: "INVALID_ARGUMENT", message: 'unknown source "typo-app"' },
        }),
        { status: 400 },
      ),
    );

    const mod = await import("./platform-api");
    await expect(mod.fetchEstateAuditLog("cookie=1", "typo-app")).rejects.toThrow(
      /unknown source/,
    );
  });
});

describe("platformRequestWithMeta", () => {
  it("returns data and meta separately", async () => {
    // vi.stubEnv, not a direct process.env write: the AI-usage block above
    // stubs the env the same way, and a bare assignment here would leak into
    // whichever test runs next in this file.
    vi.stubEnv("PLATFORM_API_ORIGIN", "http://platform-api.test");
    // The prior "refuses to call the API without an operator token" test
    // leaves the shared tokenState at null; without this the request rejects
    // before the fetch mock is ever reached.
    withToken("access-token-1");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          data: { opportunities: [] },
          // `paginationCursorMeta` for the CRM queues' own shape, plus a
          // `limit` this test also round-trips: `platformRequestWithMeta`
          // hands `meta` back untouched, whatever fields the producer sent,
          // so this fixture is not asserting the shape is EXACTLY the cursor
          // convention — it is asserting the transport drops nothing.
          meta: { ...paginationCursorMeta({ total: 7, preceding_count: 0 }), limit: 100 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    installFetchStub(fetchMock);

    const { platformRequestWithMeta } = await import("./platform-api");
    const result = await platformRequestWithMeta("crm due", "/v1/crm/queues/due?limit=100");

    expect(result.data).toEqual({ opportunities: [] });
    expect(result.meta).toEqual({ total: 7, preceding_count: 0, limit: 100 });
  });

  it("returns an undefined meta when the envelope carries none", async () => {
    vi.stubEnv("PLATFORM_API_ORIGIN", "http://platform-api.test");
    withToken("access-token-1");
    installFetchStub(
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ success: true, data: { opportunities: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    const { platformRequestWithMeta } = await import("./platform-api");
    const result = await platformRequestWithMeta("crm due", "/v1/crm/queues/due");
    expect(result.meta).toBeUndefined();
  });
});

describe("the no-operator-token signal", () => {
  it("marks the error when the session has no token row", async () => {
    vi.stubEnv("PLATFORM_API_ORIGIN", "http://platform-api.test");
    withToken(null);
    const { platformRequestWithMeta, PlatformApiError } = await import("./platform-api");
    const caught = await platformRequestWithMeta("tickets", "/v1/tickets").catch((e) => e);
    expect(caught).toBeInstanceOf(PlatformApiError);
    expect(caught.noOperatorToken).toBe(true);
  });

  it("does NOT mark an ordinary API failure", async () => {
    vi.stubEnv("PLATFORM_API_ORIGIN", "http://platform-api.test");
    withToken("access-token-1");
    installFetchStub(
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ success: false, error: { code: "FORBIDDEN", message: "nope" } }),
          { status: 403, headers: { "content-type": "application/json" } },
        ),
      ),
    );
    const { platformRequestWithMeta } = await import("./platform-api");
    const caught = await platformRequestWithMeta("tickets", "/v1/tickets").catch((e) => e);
    expect(caught.status).toBe(403);
    expect(caught.noOperatorToken).toBe(false);
  });

  it("does NOT mark a missing origin", async () => {
    vi.stubEnv("PLATFORM_API_ORIGIN", "");
    const { platformRequestWithMeta } = await import("./platform-api");
    const caught = await platformRequestWithMeta("tickets", "/v1/tickets").catch((e) => e);
    expect(caught.noOperatorToken).toBe(false);
  });

  // The branch's own failure mode, wearing better clothes. With
  // OPERATOR_TOKEN_ENCRYPT_KEY unset the callback's write fails the same check
  // this read did, so "sign in again" would be an instruction that can never
  // work — offered to every operator, on every session, forever. A
  // tesserix-postgres blip is the same shape for a few seconds. Both must stay
  // ordinary errors.
  it("does NOT mark a store that could not answer at all", async () => {
    vi.stubEnv("PLATFORM_API_ORIGIN", "http://platform-api.test");
    withUnavailableStore();
    const { platformRequestWithMeta, PlatformApiError } = await import("./platform-api");
    const caught = await platformRequestWithMeta("tickets", "/v1/tickets").catch((e) => e);
    expect(caught).toBeInstanceOf(PlatformApiError);
    expect(caught.noOperatorToken).toBe(false);
    // And it must not borrow the marked case's copy either: this session may
    // well have a token row, and saying it does not would be a second untruth.
    expect(caught.message).not.toContain("carries no platform API access token");
  });
});

/**
 * This producer's pagination lives INSIDE `data`, not in `meta`, exercised at
 * the transport level so the convention in `platformRequest`'s doc comment is
 * pinned by a test, not only asserted in prose.
 */
describe("fetchProductEntities", () => {
  it("reads pagination from data.pagination, not from meta", async () => {
    vi.stubEnv("PLATFORM_API_ORIGIN", "http://platform-api.test");
    withToken("access-token-1");
    installFetchStub(
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify(
            envelope(
              paginationInsideData(
                { data: [{ id: "u1", source: "kora", type: "users", label: "mahesh" }] },
                { page: 1, limit: 50, total: 1 },
              ),
            ),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    const result = await fetchProductEntities("kora", "users");

    expect(result.pagination).toEqual({ page: 1, limit: 50, total: 1 });
    expect(result.data[0]?.label).toBe("mahesh");
  });
});

/**
 * The onboarding funnel's federated read (#404). Two things are pinned here
 * and nowhere else: the `source` parameter — the API refuses a request
 * without one, because a funnel is one product's stages and not the estate's
 * — and the 501, which is the answer this deployment actually gives today.
 */
describe("fetchOnboardingFunnel", () => {
  const FUNNEL_DATA = {
    started: 3,
    completed: 1,
    median_completion_seconds: null,
    last_24h: { started: 1, completed: 0 },
    window: { from: "2026-08-01T00:00:00Z", to: "2026-08-30T00:00:00Z" },
  };

  it("names the product it is asking about", async () => {
    vi.stubEnv("PLATFORM_API_ORIGIN", "http://platform-api.test");
    withToken("access-token-1");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(envelope(FUNNEL_DATA)), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    installFetchStub(fetchMock);

    const funnel = await fetchOnboardingFunnel("mark8ly");

    expect(fetchMock.mock.calls[0][0]).toBe(
      "http://platform-api.test/v1/onboarding/funnel?source=mark8ly",
    );
    expect(funnel.stages).toEqual([
      { stage: "started", count: 3 },
      { stage: "completed", count: 1 },
    ]);
  });

  it("keeps the 501 status, so a parked federation never reads as an empty funnel", async () => {
    vi.stubEnv("PLATFORM_API_ORIGIN", "http://platform-api.test");
    withToken("access-token-1");
    installFetchStub(
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            success: false,
            error: { code: "not_implemented", message: "no product declares an onboarding funnel" },
          }),
          { status: 501, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    await expect(fetchOnboardingFunnel("mark8ly")).rejects.toMatchObject({ status: 501 });
  });
});

/**
 * The declarations read (#447/#448). What is pinned here is the URL, because
 * the whole value of this read is that it replaces a literal: a query
 * parameter added by a future edit would make it a filtered view of the
 * estate's declarations while still looking like the whole list, and
 * platform-api answers 400 for any parameter on this route.
 */
describe("fetchPlatformSources", () => {
  const INDEX = {
    endpoints: { onboarding: ["mark8ly"], outbox: ["mark8ly"] },
    entities: { tenants: ["mark8ly"], users: ["kora"] },
  };

  it("asks the unparameterised route and returns the deployment's declarations", async () => {
    vi.stubEnv("PLATFORM_API_ORIGIN", "http://platform-api.test");
    withToken("access-token-1");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(envelope(INDEX)), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    installFetchStub(fetchMock);

    const sources = await fetchPlatformSources();

    expect(fetchMock.mock.calls[0][0]).toBe("http://platform-api.test/v1/platform/sources");
    expect(sources.endpoints.onboarding).toEqual(["mark8ly"]);
  });

  it("fails rather than answering an empty estate when the read fails", async () => {
    // A caller must never read a failure as "nothing is declared": one is the
    // absence of a fact, the other is a fact.
    vi.stubEnv("PLATFORM_API_ORIGIN", "http://platform-api.test");
    withToken("access-token-1");
    installFetchStub(
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ success: false, error: { code: "unavailable", message: "down" } }),
          { status: 503, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    await expect(fetchPlatformSources()).rejects.toMatchObject({ status: 503 });
  });
});

/**
 * The session list's federated read (#448).
 *
 * The query is asserted against the API CONTRACT — platform-api's
 * `sessionsParameters` — rather than against whatever this module happens to
 * emit: the route rejects an unknown parameter with a 400 rather than ignoring
 * it, so a renamed key here is a broken surface, not a harmless difference.
 */
describe("fetchOnboardingSessions", () => {
  const ROW = {
    id: "sess-1",
    email: "merchant@example.com",
    status: "in_progress",
    created_at: "2026-08-28T09:00:00Z",
    last_activity_at: "2026-08-29T11:30:00Z",
    idle_hours: 21.5,
    abandoned: false,
    completed_at: null,
    tenant_id: null,
  };

  function respond(body: unknown, status = 200) {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubEnv("PLATFORM_API_ORIGIN", "http://platform-api.test");
    withToken("access-token-1");
    installFetchStub(fetchMock);
    return fetchMock;
  }

  /** The query the module actually sent, as parameters rather than as a
   *  string — key order is not part of the contract and asserting it would
   *  pin the implementation instead. */
  function sentQuery(fetchMock: ReturnType<typeof vi.fn>): URLSearchParams {
    return new URL(fetchMock.mock.calls[0][0] as string).searchParams;
  }

  it("names the product and the page size, and sends nothing else by default", async () => {
    const fetchMock = respond(envelope([ROW], { total: 1, limit: 50 }));

    await fetchOnboardingSessions("mark8ly");

    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.pathname).toBe("/v1/onboarding/sessions");
    expect([...sentQuery(fetchMock).keys()].sort()).toEqual(["limit", "source"]);
    expect(sentQuery(fetchMock).get("source")).toBe("mark8ly");
    expect(sentQuery(fetchMock).get("limit")).toBe("50");
  });

  it("sends each filter under the API's own parameter name", async () => {
    const fetchMock = respond(envelope([], { total: 0, limit: 50 }));

    await fetchOnboardingSessions("mark8ly", {
      status: "in_progress",
      createdFrom: "2026-08-01T00:00:00Z",
      createdTo: "2026-08-30T00:00:00Z",
      abandoned: "true",
    });

    const query = sentQuery(fetchMock);
    expect(query.get("status")).toBe("in_progress");
    expect(query.get("created_from")).toBe("2026-08-01T00:00:00Z");
    expect(query.get("created_to")).toBe("2026-08-30T00:00:00Z");
    expect(query.get("abandoned")).toBe("true");
  });

  it("drops a blank filter rather than filtering on the empty string", async () => {
    const fetchMock = respond(envelope([], { total: 0, limit: 50 }));

    await fetchOnboardingSessions("mark8ly", { status: "", createdFrom: undefined });

    expect(sentQuery(fetchMock).has("status")).toBe(false);
    expect(sentQuery(fetchMock).has("created_from")).toBe(false);
  });

  it("omits page 1 and sends every later page", async () => {
    const first = respond(envelope([], { total: 0, limit: 50 }));
    await fetchOnboardingSessions("mark8ly", {}, 1);
    expect(sentQuery(first).has("page")).toBe(false);

    const third = respond(envelope([], { total: 0, limit: 50 }));
    await fetchOnboardingSessions("mark8ly", {}, 3);
    expect(sentQuery(third).get("page")).toBe("3");
  });

  it("reads the rows from data and the pagination from meta", async () => {
    const fetchMock = respond(envelope([ROW], { total: 137, limit: 50 }));

    const page = await fetchOnboardingSessions("mark8ly");

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(page.total).toBe(137);
    expect(page.limit).toBe(50);
    expect(page.rows[0]?.email).toBe("merchant@example.com");
  });

  it("keeps a 400 status, so a mistyped window reaches the page as advice", async () => {
    respond(
      {
        success: false,
        error: {
          code: "BAD_REQUEST",
          message:
            "created_from must be an RFC 3339 timestamp, for example 2026-08-01T00:00:00Z",
        },
      },
      400,
    );

    await expect(
      fetchOnboardingSessions("mark8ly", { createdFrom: "2026-08-01" }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("rejects rather than returning an empty list when the body is not a list", async () => {
    // The empty-versus-unreadable rule, at the console's end of the wire.
    //
    // Asserted on the message rather than `toThrow(PlatformApiError)`, for the
    // reason recorded on "the platform API switch" above.
    //
    // This file has TWO file-scope `afterEach` hooks, and only the second one
    // calls `vi.resetModules()`. That is the one that matters here: a
    // freshly-resolved module throws a `PlatformApiError` whose class identity
    // is not the one imported at the top of this file, so an identity check
    // would fail for a reason that has nothing to do with what is asserted.
    //
    // Named as the second rather than as "this file's `afterEach`", which is
    // what stood here: a reader who takes that singular literally finds the
    // hook at the top of the file, which does NOT reset modules, and reasons
    // about the wrong teardown. Pinned in `lib/claims.guard.test.ts`.
    respond(envelope(null, { total: 0, limit: 50 }));
    await expect(fetchOnboardingSessions("mark8ly")).rejects.toThrow(
      /an unreadable list is not an empty one/,
    );
  });
});

describe("fetchProductKpis", () => {
  /** The console-facing wire shape, as the kpis handler's own Go test pins it:
   *  the metrics map sits directly in the envelope's `data`. */
  function kpisResponse(metrics: unknown) {
    return new Response(JSON.stringify(envelope(metrics)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  function stubFetch(response: Response) {
    vi.stubEnv("PLATFORM_API_ORIGIN", "http://platform-api.test");
    withToken("access-token-1");
    const fetchMock = vi.fn().mockResolvedValue(response);
    installFetchStub(fetchMock);
    return fetchMock;
  }

  it("reads the metrics map straight out of `data`, with no second wrapper", async () => {
    // The one shape mistake this read can make. There are two `data` wrappers
    // on the path and only one of them survives to here: §8.6's is unwrapped
    // by `service.go` on the product's response, and go-shared's is unwrapped
    // by `platformRequest`. A parser expecting one more would reject every
    // real answer.
    stubFetch(kpisResponse({ orders_today: 128, payments_health: "healthy" }));

    expect(await fetchProductKpis("mark8ly")).toEqual({
      orders_today: 128,
      payments_health: "healthy",
    });
  });

  it("sends the source as an encoded query parameter", async () => {
    const fetchMock = stubFetch(kpisResponse({ n: 1 }));

    await fetchProductKpis("mark8ly");

    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://platform-api.test/v1/kpis?source=mark8ly");
  });

  it("escapes a source rather than letting it add a parameter", async () => {
    // The endpoint answers 400 for a query parameter it does not read, so an
    // unescaped `&` would turn a bad slug into a confusing rejection about the
    // wrong thing.
    const fetchMock = stubFetch(kpisResponse({ n: 1 }));

    await fetchProductKpis("mark8ly&source=kora");

    const url = String(fetchMock.mock.calls[0]?.[0]);
    expect(url).toBe("http://platform-api.test/v1/kpis?source=mark8ly%26source%3Dkora");
  });

  it("preserves a 501 so the surface can report instrumentation-unavailable", async () => {
    // Kora's live answer: the product reports no headline metrics yet.
    stubFetch(
      new Response(
        JSON.stringify({ success: false, error: { code: "NOT_IMPLEMENTED", message: "no metrics" } }),
        { status: 501, headers: { "content-type": "application/json" } },
      ),
    );

    await expect(fetchProductKpis("kora")).rejects.toMatchObject({ status: 501 });
  });

  it("preserves a 503 as a distinct status, not as the 501", async () => {
    // An outage must never reach the page as "no metrics" — see
    // `writeReadError`, which calls that the more dangerous mistake.
    //
    // The removal-sensitive half of that guard. Its pair, "leaves a 503 as an
    // error — the dangerous direction" in `kpis.test.ts`, asserts the STATE an
    // operator ends up in but is enforced by `resolveState`, so it survives
    // `kpisReadError` being deleted. This one fails the moment the status
    // stops reaching the caller. Neither covers the other; keep both.
    stubFetch(
      new Response(
        JSON.stringify({
          success: false,
          error: { code: "SERVICE_UNAVAILABLE", message: "unreachable" },
        }),
        { status: 503, headers: { "content-type": "application/json" } },
      ),
    );

    await expect(fetchProductKpis("mark8ly")).rejects.toMatchObject({ status: 503 });
  });
});

/**
 * The estate trials read, and the scope it asks for.
 *
 * Asserted against the platform API's own contract — `/v1/billing/trials`
 * accepts `source`, `limit`, `include_stripe_managed` and `days` — rather than
 * against whatever this module happens to build. The default case is the one
 * that matters most: it is what production sends today, and a `days` appearing
 * there would move the window without anyone asking.
 */
describe("fetchEstateTrials", () => {
  const ROW = {
    source: "mark8ly",
    tenant_id: "t3",
    trial_ends_at: "2026-09-10T00:00:00Z",
    days_remaining: 2,
    plan: "pro",
    payment_method_on_file: false,
    status: "trialing",
  };

  function respond() {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(envelope({ data: [ROW], total: 1, failures: [] })), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubEnv("PLATFORM_API_ORIGIN", "http://platform-api.test");
    withToken("access-token-1");
    installFetchStub(fetchMock);
    return fetchMock;
  }

  function sent(fetchMock: ReturnType<typeof vi.fn>): URL {
    return new URL(fetchMock.mock.calls[0][0] as string);
  }

  // Production's request, unchanged: page size only. No `days` — the product
  // applies its own 7-day default, which is the same window its
  // trials_expiring KPI counts.
  it("asks for nothing but a page size by default", async () => {
    const fetchMock = respond();

    await fetchEstateTrials();

    expect(sent(fetchMock).pathname).toBe("/v1/billing/trials");
    expect([...sent(fetchMock).searchParams.keys()].sort()).toEqual(["limit"]);
    expect(sent(fetchMock).searchParams.get("limit")).toBe("100");
  });

  it("sends the subscriptions source under the API's own parameter name", async () => {
    const fetchMock = respond();

    await fetchEstateSubscriptions("mark8ly");

    expect(sent(fetchMock).pathname).toBe("/v1/billing/subscriptions");
    expect(sent(fetchMock).searchParams.get("source")).toBe("mark8ly");
  });

  it("sends a widened window under the API's own parameter name", async () => {
    const fetchMock = respond();

    await fetchEstateTrials(trialQueryFor({ days: 30 }));

    expect(sent(fetchMock).searchParams.get("days")).toBe("30");
    expect(sent(fetchMock).searchParams.has("include_stripe_managed")).toBe(false);
  });

  // THE coupling, asserted end to end rather than only on `trialQueryFor`:
  // "Any" that quietly excluded Stripe-managed rows would be the same
  // invisible-scope bug one level down.
  it("sends BOTH the widest window and the Stripe-managed opt-in for Any", async () => {
    const fetchMock = respond();

    await fetchEstateTrials(trialQueryFor({ days: MAX_TRIAL_WINDOW_DAYS }));

    expect(sent(fetchMock).searchParams.get("days")).toBe("365");
    expect(sent(fetchMock).searchParams.get("include_stripe_managed")).toBe("true");
  });

  it("narrows to one product with `source`", async () => {
    const fetchMock = respond();

    await fetchEstateTrials(trialQueryFor({ days: 7, source: "mark8ly" }));

    expect(sent(fetchMock).searchParams.get("source")).toBe("mark8ly");
    expect(sent(fetchMock).searchParams.has("days")).toBe(false);
  });

  // THE request the fix turns on, asserted off the URL against the platform
  // API's own parameter name. The console's landing scope opts into the
  // tenants that signed up and never completed checkout — the population an
  // operator with three such tenants saw nothing of at every window.
  //
  // It is not `fetchEstateTrials()`'s own default that changes: the bare call
  // above still sends a page size and nothing else. What changes is the query
  // the console builds for the scope it lands on.
  it("carries `include_signup` for the console's default scope", async () => {
    const fetchMock = respond();

    await fetchEstateTrials(trialQueryFor({ days: DEFAULT_TRIAL_WINDOW_DAYS }));

    expect(sent(fetchMock).pathname).toBe("/v1/billing/trials");
    expect([...sent(fetchMock).searchParams.keys()].sort()).toEqual(["include_signup", "limit"]);
    expect(sent(fetchMock).searchParams.get("include_signup")).toBe("true");
  });

  // `Trialing only` is the absence of the flag: the API offers a widening
  // opt-in and no exclusion, so sending `include_signup=false` would be a
  // parameter that says nothing.
  it("sends no `include_signup` when narrowed to Trialing only", async () => {
    const fetchMock = respond();

    await fetchEstateTrials(
      trialQueryFor({ days: DEFAULT_TRIAL_WINDOW_DAYS, status: TRIAL_STATUS_TRIALING }),
    );

    expect([...sent(fetchMock).searchParams.keys()].sort()).toEqual(["limit"]);
  });
});

/**
 * The entitlements read's REQUEST, asserted off the URL.
 *
 * It is the one billing read that must NOT send a page size, and the reason is
 * on the producer's side rather than this one's: the endpoint's parameter
 * allowlist is `source` alone, because the matrix is compiled into each
 * product's binary and answered whole. A `limit` copied across from its two
 * siblings would be an unexpected parameter, refused rather than ignored — the
 * shape of failure #421 shipped, where a caller pattern-matched a working
 * sibling whose producer did something else.
 */
describe("fetchProductEntitlements", () => {
  const MATRIX = {
    source: "mark8ly",
    catalog_mode: "test",
    features: ["stores"],
    plans: { trial: { stores: 1 }, starter: { stores: 1 }, studio: { stores: 3 }, pro: { stores: -1 } },
  };

  function respond() {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(envelope({ data: [MATRIX], failures: [] })), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubEnv("PLATFORM_API_ORIGIN", "http://platform-api.test");
    withToken("access-token-1");
    installFetchStub(fetchMock);
    return fetchMock;
  }

  function sent(fetchMock: ReturnType<typeof vi.fn>): URL {
    return new URL(fetchMock.mock.calls[0][0] as string);
  }

  it("asks for the whole estate with no parameters at all", async () => {
    const fetchMock = respond();

    const page = await fetchProductEntitlements();

    expect(sent(fetchMock).pathname).toBe("/v1/billing/entitlements");
    expect([...sent(fetchMock).searchParams.keys()]).toEqual([]);
    expect(page.data[0].catalogMode).toBe("test");
  });

  it("narrows to one product with `source`, and sends nothing else", async () => {
    const fetchMock = respond();

    await fetchProductEntitlements("mark8ly");

    expect([...sent(fetchMock).searchParams.keys()]).toEqual(["source"]);
    expect(sent(fetchMock).searchParams.get("source")).toBe("mark8ly");
  });
});

/**
 * The same read, as the CONSOLE rather than as an operator — #618.
 *
 * `/v1/billing/entitlements` is the one route T2 widened: it accepts either the
 * operator capability `billing` or the machine capability `read-entitlements`.
 * One caller selects it: the nightly parity CronJob's entitlement pass
 * (`scripts/parity-check.ts`, #146), which has no operator and cannot mint a
 * session. What these pin is that the path is correct for it, and that
 * selecting it does NOT quietly become the default for the operator surfaces.
 */
describe("fetchProductEntitlements as the console's machine identity", () => {
  const MATRIX = {
    source: "mark8ly",
    catalog_mode: "test",
    features: ["stores"],
    plans: { trial: { stores: 1 }, starter: { stores: 1 }, studio: { stores: 3 }, pro: { stores: -1 } },
  };

  function json(body: unknown) {
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  function withMachineCredential() {
    vi.stubEnv("ZITADEL_MACHINE_CLIENT_ID", "machine-client");
    vi.stubEnv("ZITADEL_MACHINE_CLIENT_SECRET", "machine-secret");
    vi.stubEnv("ZITADEL_ISSUER", "https://auth.tesserix.test");
    vi.stubEnv("ZITADEL_PROJECT_ID", "386377618200461939");
  }

  it("presents the machine's own token, never the operator's", async () => {
    vi.stubEnv("PLATFORM_API_ORIGIN", "http://platform-api.test");
    withMachineCredential();
    // An operator token IS available. The machine path must not reach for it —
    // acting as the wrong principal is the failure, not the absence of one.
    withToken("access-token-1");
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) =>
      String(url).includes("/oauth/v2/token")
        ? json({ access_token: "machine-token-1", expires_in: 3600 })
        : json(envelope({ data: [MATRIX], failures: [] })),
    );
    installFetchStub(fetchMock);

    await fetchProductEntitlements(undefined, { as: "machine" });

    const call = fetchMock.mock.calls.find(([url]) =>
      String(url).includes("/v1/billing/entitlements"),
    );
    expect(call).toBeDefined();
    const headers = new Headers(call?.[1]?.headers);
    expect(headers.get("authorization")).toBe("Bearer machine-token-1");
  });

  it("under PLATFORM_API_SIGV4 signs as the console's IAM role and sends no operator token", async () => {
    vi.stubEnv("PLATFORM_API_ORIGIN", "https://abc.lambda-url.ap-south-1.on.aws");
    vi.stubEnv("PLATFORM_API_SIGV4", "true");
    vi.stubEnv("AWS_REGION", "ap-south-1");
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDEXAMPLE");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "secret");
    // Neither credential may be reached for: the role is the identity.
    vi.stubEnv("ZITADEL_MACHINE_CLIENT_ID", "");
    withToken("access-token-1");
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      json(envelope({ data: [MATRIX], failures: [] })),
    );
    installFetchStub(fetchMock);

    await fetchProductEntitlements(undefined, { as: "machine" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const headers = new Headers(fetchMock.mock.calls[0][1]?.headers);
    expect(headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\//);
    expect(headers.get("x-operator-token")).toBeNull();
    expect(JSON.stringify([...headers])).not.toContain("access-token-1");
  });

  it("refuses without a credential, and does NOT tell an operator to sign in again", async () => {
    // The deployed state today. `noOperatorToken` would send a human after a
    // remedy that cannot work: nothing an operator does provisions a Zitadel
    // service user.
    vi.stubEnv("PLATFORM_API_ORIGIN", "http://platform-api.test");
    vi.stubEnv("ZITADEL_MACHINE_CLIENT_ID", "");
    vi.stubEnv("ZITADEL_MACHINE_CLIENT_SECRET", "");
    withToken("access-token-1");
    const fetchMock = vi.fn();
    installFetchStub(fetchMock);

    const err = await fetchProductEntitlements(undefined, { as: "machine" }).catch((e) => e);

    expect(err).toBeInstanceOf(PlatformApiError);
    expect(err.noOperatorToken).toBe(false);
    expect(err.message).toContain("no machine credential");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("delivery", () => {
  const JOB = {
    id: "job_1",
    tenant_id: "t-1",
    aggregate: "order",
    aggregate_id: "o-1",
    event_type: "order.created",
    status: "failed",
    created_at: "2026-12-15T09:00:00Z",
  };
  const PAGE = { items: [JOB], pagination: { page: 1, limit: 50, total: 1 } };

  function respond(data: unknown, status = 200) {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(envelope(data)), {
        status,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubEnv("PLATFORM_API_ORIGIN", "http://platform-api.test");
    withToken("access-token-1");
    installFetchStub(fetchMock);
    return fetchMock;
  }

  function sent(fetchMock: ReturnType<typeof vi.fn>) {
    const url = new URL(fetchMock.mock.calls[0][0] as string);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    return { url, init, headers: new Headers(init.headers) };
  }

  it("lists jobs for mark8ly with the filters under mark8ly's own names", async () => {
    const fetchMock = respond(PAGE);
    const page = await fetchOutbox({ older_than_minutes: "15" }, 2);
    const { url } = sent(fetchMock);
    expect(url.pathname).toBe("/v1/delivery/outbox");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      source: "mark8ly",
      older_than_minutes: "15",
      page: "2",
      limit: "50",
    });
    expect(page.items[0]?.id).toBe("job_1");
  });

  it("lists email sends", async () => {
    const fetchMock = respond({ items: [], pagination: { page: 1, limit: 50, total: 0 } });
    await fetchEmailSends({ status: "bounced" });
    const { url } = sent(fetchMock);
    expect(url.pathname).toBe("/v1/delivery/email-sends");
    expect(url.searchParams.get("status")).toBe("bounced");
  });

  it("requeues one job with an idempotency key", async () => {
    const fetchMock = respond({ id: "job_1", original_created_at: "x" });
    await requeueOutbox("job_1");
    const { url, init, headers } = sent(fetchMock);
    expect(init.method).toBe("POST");
    expect(url.pathname).toBe("/v1/delivery/outbox/job_1/requeue");
    expect(url.searchParams.get("source")).toBe("mark8ly");
    expect(headers.get("idempotency-key")).toMatch(/\S+/);
  });

  it("gives up on a job with the reason in the body", async () => {
    const fetchMock = respond({ id: "job_1" });
    await deadLetterOutbox("job_1", "bad payload");
    const { url, init, headers } = sent(fetchMock);
    expect(url.pathname).toBe("/v1/delivery/outbox/job_1/dead-letter");
    expect(JSON.parse(String(init.body))).toEqual({ reason: "bad payload" });
    expect(headers.get("idempotency-key")).toMatch(/\S+/);
  });

  it("retries many and returns the per-id results", async () => {
    const fetchMock = respond({
      results: [
        { id: "a", ok: true },
        { id: "b", ok: false, error: "already_published" },
      ],
    });
    const results = await requeueOutboxMany(["a", "b"]);
    const { url, init, headers } = sent(fetchMock);
    expect(url.pathname).toBe("/v1/delivery/outbox/requeue");
    expect(JSON.parse(String(init.body))).toEqual({ ids: ["a", "b"] });
    expect(headers.get("idempotency-key")).toMatch(/\S+/);
    expect(results).toEqual([
      { id: "a", ok: true },
      { id: "b", ok: false, error: "already_published" },
    ]);
  });
});

describe("fetchTenantUsage", () => {
  it("asks for one month of mark8ly's usage and parses it", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify(
          envelope({
            month: "2026-11",
            generatedAt: "2026-12-16T09:00:00Z",
            tenants: [{ tenantId: "t-1", slug: "acme", status: "active", orders: 1, emailsSent: 2, mediaBytes: 3, customDomains: 0 }],
          }),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubEnv("PLATFORM_API_ORIGIN", "http://platform-api.test");
    withToken("access-token-1");
    installFetchStub(fetchMock);

    const usage = await fetchTenantUsage("2026-11");
    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.pathname).toBe("/v1/tenant-usage");
    expect(Object.fromEntries(url.searchParams)).toEqual({ source: "mark8ly", month: "2026-11" });
    expect(usage.tenants[0]).toMatchObject({ tenantId: "t-1", mediaBytes: 3 });
  });
});

describe("store purge", () => {
  const TENANT = "mark8ly:2b0f5f9e-1f2a-4c31-9c66-6f3d2b8e5a10";
  const ENCODED = "/v1/tenants/mark8ly%3A2b0f5f9e-1f2a-4c31-9c66-6f3d2b8e5a10";

  function respond(data: unknown) {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(envelope(data)), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubEnv("PLATFORM_API_ORIGIN", "http://platform-api.test");
    withToken("access-token-1");
    installFetchStub(fetchMock);
    return fetchMock;
  }

  function sent(fetchMock: ReturnType<typeof vi.fn>) {
    const url = new URL(fetchMock.mock.calls[0][0] as string);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    return { url, init, headers: new Headers(init.headers) };
  }

  // platformCall already unwraps `data`; parsing it again made every row's
  // Suspend (and so Delete store) unusable in production.
  it("reads the reason codes through the real envelope", async () => {
    respond({ suspend: [{ code: "voluntary", label: "Voluntary — merchant asked" }] });
    const codes = await fetchLifecycleReasonCodes("mark8ly");
    expect(codes.suspend?.map((c) => c.code)).toEqual(["voluntary"]);
  });

  it("reads the preview for the namespaced id", async () => {
    const fetchMock = respond({
      tenant_id: "t1",
      tenant_name: "Acme",
      status: "suspended",
      store_slugs: ["acme"],
      tables: [{ table: "orders", rows: 3 }],
      total_rows: 3,
    });
    const preview = await fetchStorePurgePreview(TENANT);
    const { url, init } = sent(fetchMock);
    expect(url.pathname).toBe(`${ENCODED}/purge/preview`);
    expect(init.method ?? "GET").toBe("GET");
    expect(preview.storeSlugs).toEqual(["acme"]);
  });

  it("posts the preview's slugs, the reason and an idempotency key", async () => {
    const fetchMock = respond({ tenant_name: "Acme", total_rows: 3, purged_at: "2026-12-16T10:00:00Z" });
    const result = await postStorePurge({
      tenantId: TENANT,
      storeSlugs: ["acme"],
      reasonCode: "abandoned",
      reason: "never onboarded",
    });
    const { url, init, headers } = sent(fetchMock);
    expect(init.method).toBe("POST");
    expect(url.pathname).toBe(`${ENCODED}/purge`);
    expect(headers.get("idempotency-key")).toMatch(/\S+/);
    expect(JSON.parse(String(init.body))).toEqual({
      store_slugs: ["acme"],
      reason_code: "abandoned",
      reason: "never onboarded",
    });
    expect(result.totalRows).toBe(3);
  });

  it("never sends free text on an erasure request", async () => {
    const fetchMock = respond({ tenant_name: "Acme", total_rows: 0, purged_at: "x" });
    await postStorePurge({
      tenantId: TENANT,
      storeSlugs: [],
      reasonCode: "erasure_request",
      reason: "Jane Doe asked",
    });
    const { init } = sent(fetchMock);
    expect(String(init.body)).not.toContain("Jane");
    expect(JSON.parse(String(init.body))).toEqual({ store_slugs: [], reason_code: "erasure_request" });
  });
});
