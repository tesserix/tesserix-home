import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { middleware } from "./middleware";

// The site is the marketing site only: no session, no sign-in. Nothing here may
// ever be redirected to a sign-in page.
const noSignIn = (r: Response) => {
  expect(r.status).toBe(200);
  expect(r.headers.get("location")).toBeNull();
  expect(r.headers.get("x-middleware-next")).toBe("1");
};

describe("middleware", () => {
  it.each(["/", "/products", "/contact", "/privacy", "/admin", "/admin/leads", "/login"])(
    "GET %s is not redirected to a sign-in page",
    async (path) => {
      noSignIn(await middleware(new NextRequest(`https://tesserix.app${path}`)));
    },
  );

  it.each(["/api/contact", "/api/waitlist", "/webhooks/sendgrid", "/api/revalidate"])(
    "POST %s without Origin or cookie reaches the route",
    async (path) => {
      const r = await middleware(
        new NextRequest(`https://tesserix.app${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      );
      noSignIn(r);
    },
  );
});
