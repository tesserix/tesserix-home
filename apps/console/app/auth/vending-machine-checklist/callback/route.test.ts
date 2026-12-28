import { NextRequest } from "next/server";
import { afterEach, expect, it, vi } from "vitest";
import { GET } from "./route";
import { verifyVendingToken } from "@/lib/vending-auth";

vi.mock("@/lib/vending-auth", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/vending-auth")>()),
  verifyVendingToken: vi.fn(),
}));

const base = "https://questionnaire.tesserix.app/auth/vending-machine-checklist";
const flow = "__Secure-vending-google";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each(["vending-business", "vending-profit", "vending-revenue", "https://untrusted.example"])("binds the Google flow to an allowed app for %s", async app => {
  vi.stubEnv("VENDING_GOOGLE_DOMAIN", "https://example.test");
  vi.stubEnv("VENDING_CLIENT_ID", "test-client");
  vi.stubEnv("VENDING_CLIENT_SECRET", "test-only");
  vi.mocked(verifyVendingToken).mockResolvedValue("approved");
  const exchange = vi.fn().mockResolvedValue(Response.json({ id_token: "signed", refresh_token: "remember-this-device" }));
  vi.stubGlobal("fetch", exchange);
  const start = await GET(new NextRequest(base + "/callback?start=1&app=" + encodeURIComponent(app)));
  const query = new URL(start.headers.get("location")!).searchParams;
  expect(query.get("identity_provider")).toBe("Google");
  expect(query.get("code_challenge_method")).toBe("S256");
  const finish = (state: string) => {
    const request = new NextRequest(base + "/callback?code=test&state=" + state);
    request.cookies.set(flow, start.cookies.get(flow)!.value);
    return GET(request);
  };
  expect((await finish("unrelated")).headers.get("location")).toContain("error=google");
  expect(exchange).not.toHaveBeenCalled();
  const result = await finish(query.get("state")!);
  expect(verifyVendingToken).toHaveBeenCalledWith("signed");
  expect(result.headers.get("location")).toBe(app.startsWith("vending-") ? base + "?app=" + app : base);
  expect(result.cookies.get("__Secure-vending-id")?.httpOnly).toBe(true);
  expect(result.cookies.get("__Secure-vending-id")?.maxAge).toBe(86400);
  const remembered = result.cookies.get("__Secure-vending-remember");
  expect(remembered).toMatchObject({ httpOnly: true, secure: true, maxAge: 2592000 });
  expect(remembered?.value).not.toContain("remember-this-device");
});
