import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const here = (p: string) => path.join(import.meta.dirname, p);

describe("public surface", () => {
  it.each(["admin", "api/admin", "api/internal", "api/auth", "api/otto", "login", "auth", "webhooks"])(
    "app/%s is gone (the console replaced the old admin)",
    (p) => expect(existsSync(here(p))).toBe(false),
  );

  it.each([
    "(marketing)/page.tsx",
    "layout.tsx",
    "error.tsx",
    "not-found.tsx",
    "loading.tsx",
    "opengraph-image.tsx",
    "robots.ts",
    "sitemap.ts",
    "llms.txt",
    "seo",
    "analytics.tsx",
    "api/contact",
    "api/waitlist",
    "api/analytics-config",
    "api/revalidate",
    "api/health",
    "api/form-stamp",
  ])("app/%s is kept", (p) => expect(existsSync(here(p))).toBe(true));
});
