import { describe, expect, it, vi } from "vitest";
import type { JWTPayload } from "jose";
import { RESOURCE_URL, uuidFromSub, verifyConnectorToken } from "./oauth";

const CONNECTOR = "connector-client-1";
const base: JWTPayload = { sub: "sub-ops", token_use: "access", client_id: CONNECTOR, aud: RESOURCE_URL };
const owner = (record: { email: string | null; capabilities: string[] } | null) => vi.fn(async () => record as never);
const run = (payload: JWTPayload | Error, ownerRecord: Parameters<typeof owner>[0] = { email: "ops@tesserix.app", capabilities: ["read", "crm", "hard-delete"] }) =>
  verifyConnectorToken("a.b.c", {
    verify: async () => {
      if (payload instanceof Error) throw payload;
      return payload;
    },
    owner: owner(ownerRecord),
    connectorClientId: CONNECTOR,
  });

describe("Claude's OAuth token at the connector", () => {
  it("becomes the person, via Claude, with CRM access only", async () => {
    expect(await run({ ...base, aud: RESOURCE_URL })).toEqual({
      kind: "personal",
      keyId: uuidFromSub("sub-ops"),
      ownerSub: "sub-ops",
      ownerEmail: "ops@tesserix.app",
      capabilities: ["read", "crm"],
      actor: "ops@tesserix.app via Claude",
    });
  });

  it("accepts a token issued to Claude's metadata URL as the client", async () => {
    expect(await run({ ...base, client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata" })).not.toBeNull();
  });

  it("requires the token to be bound to this resource", async () => {
    const { aud: _drop, ...unbound } = base;
    expect(await run(unbound)).toBeNull();
  });

  it("throws when Cognito's keys cannot be fetched, so the caller retries instead of signing in again", async () => {
    const { errors } = await import("jose");
    await expect(run(new errors.JWKSTimeout())).rejects.toThrow();
    await expect(run(new TypeError("fetch failed"))).rejects.toThrow();
  });

  it("refuses the console's own session token, an id token, and a token for another resource", async () => {
    expect(await run({ ...base, client_id: "console-client" })).toBeNull();
    expect(await run({ ...base, token_use: "id" })).toBeNull();
    expect(await run({ ...base, aud: "https://elsewhere.example/api" })).toBeNull();
  });

  it("refuses a token that fails verification, without throwing", async () => {
    const { errors } = await import("jose");
    expect(await run(new errors.JWTExpired("expired", {}))).toBeNull();
    expect(await run(new errors.JWSSignatureVerificationFailed())).toBeNull();
    expect(await run(new errors.JWSInvalid())).toBeNull();
  });

  it("refuses when the owner is gone, disabled or has no CRM access", async () => {
    expect(await run(base, null)).toBeNull();
    expect(await run(base, { email: "x@y", capabilities: ["read"] })).toBeNull();
  });

  it("derives a stable, UUID-shaped rate-limit key from the person", () => {
    expect(uuidFromSub("sub-ops")).toBe(uuidFromSub("sub-ops"));
    expect(uuidFromSub("sub-ops")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(uuidFromSub("sub-other")).not.toBe(uuidFromSub("sub-ops"));
  });
});
