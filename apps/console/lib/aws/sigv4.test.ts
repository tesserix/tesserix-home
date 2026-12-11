import { afterEach, describe, expect, it, vi } from "vitest";

import { sigv4Enabled } from "./sigv4";

afterEach(() => vi.unstubAllEnvs());

describe("sigv4Enabled", () => {
  it("is on only for exactly 'true'", () => {
    vi.stubEnv("PLATFORM_API_SIGV4", "true");
    expect(sigv4Enabled()).toBe(true);
    vi.stubEnv("PLATFORM_API_SIGV4", "1");
    expect(sigv4Enabled()).toBe(false);
  });
});
