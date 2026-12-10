import { afterEach, describe, expect, it, vi } from "vitest";

const redirect = vi.hoisted(() =>
  vi.fn((to: string) => {
    throw new Error(`NEXT_REDIRECT:${to}`);
  }),
);
vi.mock("next/navigation", () => ({ redirect }));

import LoginPage from "./page";

afterEach(() => vi.unstubAllEnvs());

describe("/login with IDENTITY_PROVIDER=cognito", () => {
  it("sends the browser straight to /auth/login and renders no form", async () => {
    vi.stubEnv("IDENTITY_PROVIDER", "cognito");

    await expect(LoginPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      "NEXT_REDIRECT:/auth/login",
    );
    expect(redirect).toHaveBeenCalledWith("/auth/login");
  });
});
