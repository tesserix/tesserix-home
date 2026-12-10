import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/cognito-signin", () => ({}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT:${to}`);
  },
}));
vi.mock("@/lib/auth/zitadel-login-client", () => ({
  loginClientConfig: vi.fn(),
  listLoginPolicyIdps: vi.fn(),
}));

import LoginPage from "./page";
import { CognitoLoginForm } from "./cognito-login-form";

afterEach(() => vi.unstubAllEnvs());

/** The rendered tree's form element, wherever the Shell puts it. */
function find(node: unknown, type: unknown): { props: Record<string, unknown> } | null {
  if (!node || typeof node !== "object") return null;
  const el = node as { type?: unknown; props?: { children?: unknown } };
  if (el.type === type) return el as { props: Record<string, unknown> };
  const kids = el.props?.children;
  for (const child of Array.isArray(kids) ? kids : [kids]) {
    const hit = find(child, type);
    if (hit) return hit;
  }
  if (typeof el.type === "function") return find((el.type as (p: unknown) => unknown)(el.props), type);
  return null;
}

describe("/login with IDENTITY_PROVIDER=cognito", () => {
  it("renders the console's own form, not a redirect to managed login", async () => {
    vi.stubEnv("IDENTITY_PROVIDER", "cognito");
    const page = await LoginPage({ searchParams: Promise.resolve({ returnTo: "/platform/crm" }) });
    expect(find(page, CognitoLoginForm)?.props.returnTo).toBe("/platform/crm");
  });

  it("drops an off-site returnTo", async () => {
    vi.stubEnv("IDENTITY_PROVIDER", "cognito");
    const page = await LoginPage({ searchParams: Promise.resolve({ returnTo: "//evil.example" }) });
    expect(find(page, CognitoLoginForm)?.props.returnTo).toBe("/");
  });
});

describe("/login under Zitadel, reached from a console 'sign in again' link", () => {
  it("forwards to the /auth/login flow with the same return path", async () => {
    await expect(
      LoginPage({ searchParams: Promise.resolve({ returnTo: "/platform/crm?stage=new" }) }),
    ).rejects.toThrow("NEXT_REDIRECT:/auth/login?returnTo=%2Fplatform%2Fcrm%3Fstage%3Dnew");
  });

  it("never forwards an off-site returnTo", async () => {
    await expect(
      LoginPage({ searchParams: Promise.resolve({ returnTo: "//evil.example" }) }),
    ).rejects.toThrow("NEXT_REDIRECT:/auth/login?returnTo=%2F");
  });
});
