import { beforeEach, describe, expect, it, vi } from "vitest";
import type { KeyPrincipal } from "@/lib/crm-keys/keys";

const verifyApiKey = vi.fn();
vi.mock("@/lib/crm-keys/keys", () => ({ verifyApiKey: (...a: unknown[]) => verifyApiKey(...a) }));
const verifyConnectorToken = vi.fn();
vi.mock("@/lib/crm-keys/oauth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/crm-keys/oauth")>()),
  verifyConnectorToken: (...a: unknown[]) => verifyConnectorToken(...a),
}));
const runTool = vi.fn();
const consumeWrite = vi.fn();
vi.mock("@/lib/crm-connector/tools", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/crm-connector/tools")>()),
  runTool: (...a: unknown[]) => runTool(...a),
}));
vi.mock("@/lib/crm-connector/rate-limit", () => ({ consumeWrite: (...a: unknown[]) => consumeWrite(...a) }));

const { POST, GET } = await import("./route");

const MUSE: KeyPrincipal = { kind: "agent", keyId: "k-muse", agent: "muse", actor: "agent:muse" };
const AUDIT: KeyPrincipal = { kind: "agent", keyId: "k-audit", agent: "claude-audit", actor: "agent:claude-audit" };
const PERSON: KeyPrincipal = {
  kind: "personal",
  keyId: "k-ops",
  ownerSub: "sub-ops",
  ownerEmail: "ops@tesserix.app",
  capabilities: ["read", "crm"],
  actor: "ops@tesserix.app via Claude",
};

function rpc(method: string, params: unknown = {}, id = 1, key: string | null = "txk_test") {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18",
  };
  if (key) headers["x-forwarded-authorization"] = `Bearer ${key}`;
  return new Request("https://console.tesserix.app/api/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

async function call(principal: KeyPrincipal, method: string, params: unknown = {}) {
  verifyApiKey.mockResolvedValue(principal);
  const res = await POST(rpc(method, params));
  return { status: res.status, body: (await res.json()) as { result?: Record<string, unknown>; error?: unknown } };
}

const toolNames = async (principal: KeyPrincipal) =>
  ((await call(principal, "tools/list")).body.result?.tools as { name: string }[]).map((t) => t.name);

beforeEach(() => {
  vi.clearAllMocks();
  consumeWrite.mockResolvedValue({ ok: true });
  runTool.mockResolvedValue({ ok: true, data: { organisationId: "o1" } });
});

describe("POST /api/mcp", () => {
  it("answers 401, with no tools, to a missing or unknown key", async () => {
    let res = await POST(rpc("tools/list", {}, 1, null));
    expect(res.status).toBe(401);
    expect(JSON.stringify(await res.json())).not.toContain("tools");

    verifyApiKey.mockResolvedValue(null);
    res = await POST(rpc("tools/list"));
    expect(res.status).toBe(401);
  });

  it("answers 503, not 500, when the key cannot be checked", async () => {
    verifyApiKey.mockRejectedValue(new Error("db down"));
    expect((await POST(rpc("tools/list"))).status).toBe(503);
  });

  it("initializes", async () => {
    const { status, body } = await call(MUSE, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(status).toBe(200);
    expect(body.result?.serverInfo).toMatchObject({ name: "tesserix-crm" });
  });

  it("lists only the tools each key may use", async () => {
    expect(await toolNames(MUSE)).toEqual(["search_leads", "get_lead", "check_duplicate", "add_lead", "update_lead"]);
    expect(await toolNames(AUDIT)).toEqual(["search_leads", "get_lead", "check_duplicate", "update_lead", "review_lead"]);
    expect(await toolNames(PERSON)).toHaveLength(7);
  });

  it("runs a write tool for the key's principal, after counting it", async () => {
    const { body } = await call(MUSE, "tools/call", {
      name: "add_lead",
      arguments: { name: "Krafty", instagramHandle: "krafty.knots" },
    });
    expect(consumeWrite).toHaveBeenCalledWith("k-muse");
    expect(runTool).toHaveBeenCalledWith(MUSE, "add_lead", expect.objectContaining({ instagramHandle: "krafty.knots" }));
    expect(body.result?.isError).toBeFalsy();
    expect(JSON.stringify(body.result?.content)).toContain("o1");
  });

  it("does not count reads against the limit", async () => {
    await call(MUSE, "tools/call", { name: "search_leads", arguments: {} });
    expect(consumeWrite).not.toHaveBeenCalled();
    expect(runTool).toHaveBeenCalledWith(MUSE, "search_leads", {});
  });

  it("returns a tool refusal as an error result", async () => {
    runTool.mockResolvedValue({ ok: false, error: "Already in the CRM" });
    const { body } = await call(MUSE, "tools/call", { name: "add_lead", arguments: { name: "K", instagramHandle: "k" } });
    expect(body.result?.isError).toBe(true);
    expect(JSON.stringify(body.result?.content)).toContain("Already in the CRM");
  });

  it("refuses past the rate limit without running the tool", async () => {
    consumeWrite.mockResolvedValue({ ok: false, retryAfterSeconds: 12 });
    const { body } = await call(MUSE, "tools/call", { name: "add_lead", arguments: { name: "K", instagramHandle: "k" } });
    expect(body.result?.isError).toBe(true);
    expect(JSON.stringify(body.result?.content)).toContain("12");
    expect(runTool).not.toHaveBeenCalled();
  });

  it("hides the cause when counting a write fails", async () => {
    consumeWrite.mockRejectedValue(new Error("connect ECONNREFUSED 10.0.3.7:5432"));
    const { body } = await call(MUSE, "tools/call", { name: "add_lead", arguments: { name: "K", instagramHandle: "k" } });
    expect(body.result?.isError).toBe(true);
    expect(JSON.stringify(body)).not.toContain("10.0.3.7");
    expect(runTool).not.toHaveBeenCalled();
  });

  it("rejects invalid input without running the tool", async () => {
    const { body } = await call(MUSE, "tools/call", { name: "search_leads", arguments: { limit: 500 } });
    expect(runTool).not.toHaveBeenCalled();
    expect(body.error ?? body.result?.isError).toBeTruthy();
  });

  it("does not let Muse call a tool it was not given", async () => {
    const { body } = await call(MUSE, "tools/call", { name: "review_lead", arguments: { organisationId: "x", decision: "approved" } });
    expect(runTool).not.toHaveBeenCalled();
    expect(body.error ?? body.result?.isError).toBeTruthy();
  });
});

describe("OAuth at /api/mcp", () => {
  it("points an unauthenticated caller at the sign-in metadata", async () => {
    const res = await POST(rpc("tools/list", {}, 1, null));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://console.tesserix.app/.well-known/oauth-protected-resource/api/mcp", scope="openid email profile"',
    );
  });

  it("checks a non-key bearer as an OAuth token, and a txk_ bearer as a key", async () => {
    verifyConnectorToken.mockResolvedValue(PERSON);
    const res = await POST(rpc("tools/list", {}, 1, "eyJhbGciOi.payload.sig"));
    expect(res.status).toBe(200);
    expect(verifyConnectorToken).toHaveBeenCalledWith("eyJhbGciOi.payload.sig");
    expect(verifyApiKey).not.toHaveBeenCalled();

    verifyConnectorToken.mockClear();
    verifyApiKey.mockResolvedValue(MUSE);
    await POST(rpc("tools/list", {}, 1, "txk_test"));
    expect(verifyApiKey).toHaveBeenCalledWith("txk_test");
    expect(verifyConnectorToken).not.toHaveBeenCalled();
  });

  it("answers an expired or wrong token with the same 401 pointer", async () => {
    verifyConnectorToken.mockResolvedValue(null);
    const res = await POST(rpc("tools/list", {}, 1, "eyJ.bad.token"));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata=");
  });
});

describe("GET /api/mcp", () => {
  it("is not offered (the server is stateless)", async () => {
    expect((await GET()).status).toBe(405);
  });
});
