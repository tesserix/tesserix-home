import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { verifyVendingToken, sessionName } from "./vending-auth";
import { rememberName, rememberOperator, restoreOperator, forgetOperator } from "./vending-session";

vi.mock("./vending-auth", async original => ({
  ...await original<typeof import("./vending-auth")>(),
  verifyVendingToken: vi.fn(),
}));

const exchange = vi.fn();
beforeEach(() => {
  vi.stubEnv("VENDING_CLIENT_ID", "vending-test");
  vi.stubEnv("VENDING_CLIENT_SECRET", "test-only");
  vi.stubEnv("VENDING_GOOGLE_DOMAIN", "https://example.test");
  vi.stubGlobal("fetch", exchange);
  exchange.mockResolvedValue(Response.json({ id_token: "renewed" }));
  vi.mocked(verifyVendingToken).mockResolvedValue("same-user");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function request() {
  const req = new NextRequest("https://questionnaire.tesserix.app/auth/vending-machine-checklist");
  req.cookies.set(rememberName, await rememberOperator("same-user", "refresh-value"));
  return req;
}

it("restores the approved operator and passes the new session to the current request", async () => {
  const req = await request();
  const response = await restoreOperator(req);
  expect(req.cookies.get(sessionName)?.value).toBe("renewed");
  expect(response.cookies.get(sessionName)).toMatchObject({ maxAge: 86400, httpOnly: true, secure: true });
  expect(exchange.mock.calls[0][1].body.get("grant_type")).toBe("refresh_token");
});

it("rejects a different identity and clears the remembered login", async () => {
  vi.mocked(verifyVendingToken).mockResolvedValue("other");
  const response = await restoreOperator(await request());
  expect(response.cookies.get(sessionName)).toBeUndefined();
  expect(response.cookies.get(rememberName)?.maxAge).toBe(0);
});

it("does not renew after explicit logout even when revocation is unavailable", async () => {
  const req = await request();
  req.cookies.set(sessionName, "active");
  exchange.mockRejectedValue(new Error("offline"));
  const clear = vi.fn((name: string) => { req.cookies.delete(name); });
  await forgetOperator(req.cookies.get(rememberName)?.value, clear);
  expect(exchange).toHaveBeenCalledWith("https://example.test/oauth2/revoke", expect.anything());
  expect(req.cookies.has(rememberName)).toBe(false);
  expect(req.cookies.has(sessionName)).toBe(false);
  await restoreOperator(req);
  expect(exchange).toHaveBeenCalledTimes(1);
});

it("uses the existing daily session without contacting Cognito", async () => {
  const req = await request();
  req.cookies.set(sessionName, "active");
  await restoreOperator(req);
  expect(exchange).not.toHaveBeenCalled();
});

it("expires the remembered login after 30 days without a network request", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const req = await request();
    vi.setSystemTime(Date.now() + 31 * 86400 * 1000);
    const response = await restoreOperator(req);
    expect(response.cookies.get(rememberName)?.maxAge).toBe(0);
    expect(exchange).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
