import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { middleware } from "./middleware";

const SITE = "https://tesserix.app";
const req = (path: string, init: { method?: string; headers?: Record<string, string> } = {}) =>
  middleware(
    new NextRequest(`${SITE}${path}`, {
      method: init.method ?? "POST",
      headers: init.headers,
      body: init.method === "GET" ? undefined : "{}",
    }),
  );
const passes = (r: Response) => {
  expect(r.status).toBe(200);
  expect(r.headers.get("location")).toBeNull();
  expect(r.headers.get("x-middleware-next")).toBe("1");
};

describe("CSRF guard on public API writes", () => {
  it.each(["/api/contact", "/api/waitlist"])("%s: cross-origin Origin is 403", async (p) => {
    expect((await req(p, { headers: { origin: "https://evil.example" } })).status).toBe(403);
  });

  it("same-origin Origin passes", async () => {
    passes(await req("/api/contact", { headers: { origin: SITE } }));
  });

  it("no Origin but same-origin Referer passes", async () => {
    passes(await req("/api/waitlist", { headers: { referer: `${SITE}/products/fe3dr` } }));
  });

  it("no Origin and cross-origin Referer is 403", async () => {
    expect((await req("/api/contact", { headers: { referer: "https://evil.example/x" } })).status).toBe(403);
  });

  it("a cross-origin Origin is not rescued by a same-origin Referer", async () => {
    const r = await req("/api/contact", { headers: { origin: "https://evil.example", referer: SITE } });
    expect(r.status).toBe(403);
  });

  it("neither header is 403", async () => {
    expect((await req("/api/contact")).status).toBe(403);
  });

  it("POST /api/revalidate without Origin passes (x-cms-secret)", async () => {
    passes(await req("/api/revalidate", { headers: { "x-cms-secret": "x" } }));
  });

  it.each(["/", "/products", "/contact", "/privacy", "/admin", "/login"])("GET %s passes, never redirected", async (p) => {
    passes(await req(p, { method: "GET" }));
  });

  it("POST /webhooks/sendgrid without Origin passes (signature-verified, outside /api)", async () => {
    passes(await req("/webhooks/sendgrid"));
  });
});
