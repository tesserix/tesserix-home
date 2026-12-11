import { afterEach, describe, expect, it, vi } from "vitest";

import { ensureSsmEnv, loadSsmEnv } from "./ssm-env";

const ok = (value: string) =>
  new Response(JSON.stringify({ Parameter: { Name: "x", Value: value } }), { status: 200 });
const as = (f: unknown) => f as typeof fetch;

afterEach(() => {
  delete process.env.SSM_TEST_A;
  delete process.env.SSM_TEST_B;
  vi.unstubAllEnvs();
});

describe("loadSsmEnv", () => {
  it("reads each unset variable through the extension, with the session token", async () => {
    vi.stubEnv("AWS_SESSION_TOKEN", "tok");
    process.env.SSM_TEST_B = "already-set";
    const fetchImpl = vi.fn(async () => ok("s3cret"));
    await loadSsmEnv("SSM_TEST_A=/t/a, SSM_TEST_B=/t/b", as(fetchImpl));
    expect(process.env.SSM_TEST_A).toBe("s3cret");
    expect(process.env.SSM_TEST_B).toBe("already-set");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://localhost:2773/systemsmanager/parameters/get?withDecryption=true&name=%2Ft%2Fa");
    expect((init.headers as Record<string, string>)["X-Aws-Parameters-Secrets-Token"]).toBe("tok");
  });

  it("is a no-op without SSM_ENV", async () => {
    const fetchImpl = vi.fn();
    await loadSsmEnv(undefined, as(fetchImpl));
    await loadSsmEnv("  ", as(fetchImpl));
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fails on a missing parameter, an empty value, a malformed or an empty entry", async () => {
    await expect(loadSsmEnv("SSM_TEST_A=/t/a", as(vi.fn(async () => new Response("no", { status: 400 }))))).rejects.toThrow("/t/a");
    await expect(loadSsmEnv("SSM_TEST_A=/t/a", as(vi.fn(async () => ok(""))))).rejects.toThrow("empty");
    await expect(loadSsmEnv("garbage", as(vi.fn()))).rejects.toThrow("malformed");
    // Same as the Go loader: a stray comma is refused, not skipped.
    await expect(loadSsmEnv("SSM_TEST_A=/t/a,,", as(vi.fn(async () => ok("v"))))).rejects.toThrow("malformed");
    await expect(loadSsmEnv("SSM_TEST_A=?", as(vi.fn()))).rejects.toThrow("malformed");
  });

  it("leaves an optional entry unset when it cannot be read, and reads it when it can", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchImpl = vi.fn(async (url: string) =>
      url.includes("missing") ? new Response("no", { status: 400 }) : ok(url.includes("blank") ? "" : "v"),
    );
    await loadSsmEnv("SSM_TEST_A=?/t/missing, SSM_TEST_B=?/t/b", as(fetchImpl));
    expect(process.env.SSM_TEST_A).toBeUndefined();
    expect(process.env.SSM_TEST_B).toBe("v");
    expect(fetchImpl.mock.calls[1]?.[0]).toContain("name=%2Ft%2Fb");
    delete process.env.SSM_TEST_B;
    await loadSsmEnv("SSM_TEST_B=?/t/blank", as(fetchImpl));
    expect(process.env.SSM_TEST_B).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});

describe("ensureSsmEnv", () => {
  it("does not cache a failure: the next call reads again and succeeds", async () => {
    vi.stubEnv("SSM_ENV", "SSM_TEST_A=/t/a");
    const missing = vi.fn(async () => new Response("no", { status: 400 }));
    await expect(ensureSsmEnv(as(missing))).rejects.toThrow("/t/a");
    expect(process.env.SSM_TEST_A).toBeUndefined();

    const present = vi.fn(async () => ok("later"));
    await ensureSsmEnv(as(present));
    expect(process.env.SSM_TEST_A).toBe("later");
    // Once loaded, it is memoised.
    await ensureSsmEnv(as(present));
    expect(present).toHaveBeenCalledTimes(1);
  });
});
