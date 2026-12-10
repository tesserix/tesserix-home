import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { afterEach, describe, expect, it } from "vitest";
import { verifyCognitoAccessToken, verifyCognitoIdToken } from "./cognito";

const CLIENT = "client-1";
let server: Server | undefined;

afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = undefined;
});

/** A local JWKS endpoint at Cognito's path, serving one RS256 key. */
async function harness() {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" };
  server = createServer((req, res) => {
    if (req.url === "/.well-known/jwks.json") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ keys: [jwk] }));
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  const issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sign = (claims: Record<string, unknown>, opts: { iss?: string; aud?: string; exp?: number } = {}) => {
    const jwt = new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "k" })
      .setSubject("sub-1")
      .setIssuer(opts.iss ?? issuer)
      .setIssuedAt()
      .setExpirationTime(opts.exp ?? Math.floor(Date.now() / 1000) + 600);
    if (opts.aud) jwt.setAudience(opts.aud);
    return jwt.sign(privateKey);
  };
  return { issuer, sign };
}

describe("verifyCognitoIdToken", () => {
  it("returns the identity of a valid token", async () => {
    const { issuer, sign } = await harness();
    const t = await sign({ token_use: "id", email: "a@b.c", nonce: "n" }, { aud: CLIENT });
    await expect(verifyCognitoIdToken(t, { issuer, clientId: CLIENT }, "n")).resolves.toMatchObject({
      sub: "sub-1",
      email: "a@b.c",
    });
  });

  it.each([
    ["wrong nonce", { token_use: "id", email: "a@b.c", nonce: "x" }, { aud: CLIENT }],
    ["wrong audience", { token_use: "id", email: "a@b.c", nonce: "n" }, { aud: "other" }],
    ["wrong issuer", { token_use: "id", email: "a@b.c", nonce: "n" }, { aud: CLIENT, iss: "https://evil" }],
    ["expired", { token_use: "id", email: "a@b.c", nonce: "n" }, { aud: CLIENT, exp: 1 }],
    ["an access token", { token_use: "access", email: "a@b.c", nonce: "n" }, { aud: CLIENT }],
    ["no email", { token_use: "id", nonce: "n" }, { aud: CLIENT }],
  ])("rejects %s", async (_l, claims, opts) => {
    const { issuer, sign } = await harness();
    const t = await sign(claims, opts);
    await expect(verifyCognitoIdToken(t, { issuer, clientId: CLIENT }, "n")).rejects.toThrow();
  });

  // InitiateAuth/RespondToAuthChallenge tokens carry no nonce (no redirect to replay).
  it("accepts a nonce-less token when no nonce is expected", async () => {
    const { issuer, sign } = await harness();
    const t = await sign({ token_use: "id", email: "a@b.c" }, { aud: CLIENT });
    await expect(verifyCognitoIdToken(t, { issuer, clientId: CLIENT }, null)).resolves.toMatchObject({ sub: "sub-1" });
  });

  it("rejects a token carrying a nonce when none is expected", async () => {
    const { issuer, sign } = await harness();
    const t = await sign({ token_use: "id", email: "a@b.c", nonce: "n" }, { aud: CLIENT });
    await expect(verifyCognitoIdToken(t, { issuer, clientId: CLIENT }, null)).rejects.toThrow();
  });
});

describe("verifyCognitoAccessToken", () => {
  it("returns the known capabilities and drops unknown ones", async () => {
    const { issuer, sign } = await harness();
    const t = await sign({ token_use: "access", client_id: CLIENT, capabilities: ["read", "crm", "bogus"] });
    await expect(verifyCognitoAccessToken(t, { issuer, clientId: CLIENT })).resolves.toEqual(["read", "crm"]);
  });

  it("grants nothing when the claim is absent", async () => {
    const { issuer, sign } = await harness();
    const t = await sign({ token_use: "access", client_id: CLIENT });
    await expect(verifyCognitoAccessToken(t, { issuer, clientId: CLIENT })).resolves.toEqual([]);
  });

  it.each([
    ["an id token", { token_use: "id", client_id: CLIENT, capabilities: ["read"] }, {}],
    ["another client", { token_use: "access", client_id: "other", capabilities: ["read"] }, {}],
    ["another issuer", { token_use: "access", client_id: CLIENT, capabilities: ["read"] }, { iss: "https://evil" }],
    ["expired", { token_use: "access", client_id: CLIENT, capabilities: ["read"] }, { exp: 1 }],
  ])("rejects %s", async (_l, claims, opts) => {
    const { issuer, sign } = await harness();
    const t = await sign(claims, opts);
    await expect(verifyCognitoAccessToken(t, { issuer, clientId: CLIENT })).rejects.toThrow();
  });
});
