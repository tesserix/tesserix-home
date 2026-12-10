import { afterEach, describe, expect, it, vi } from "vitest";

import { loadSsmEnv } from "./ssm-env";

const ok = (value: string) =>
  new Response(JSON.stringify({ Parameter: { Name: "x", Value: value } }), { status: 200 });

describe("loadSsmEnv", () => {
  afterEach(() => {
    delete process.env.SSM_TEST_A;
    delete process.env.SSM_TEST_B;
  });

  it("reads each unset variable through the extension, with the session token", async () => {
    vi.stubEnv("AWS_SESSION_TOKEN", "tok");
    process.env.SSM_TEST_B = "already-set";
    const fetchImpl = vi.fn(async () => ok("s3cret"));
    await loadSsmEnv("SSM_TEST_A=/t/a, SSM_TEST_B=/t/b", fetchImpl as unknown as typeof fetch);
    expect(process.env.SSM_TEST_A).toBe("s3cret");
    expect(process.env.SSM_TEST_B).toBe("already-set");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://localhost:2773/systemsmanager/parameters/get?withDecryption=true&name=%2Ft%2Fa");
    expect((init.headers as Record<string, string>)["X-Aws-Parameters-Secrets-Token"]).toBe("tok");
  });

  it("is a no-op without SSM_ENV", async () => {
    const fetchImpl = vi.fn();
    await loadSsmEnv(undefined, fetchImpl as unknown as typeof fetch);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fails on a missing parameter, an empty value or a malformed entry", async () => {
    const missing = vi.fn(async () => new Response("nope", { status: 400 }));
    await expect(loadSsmEnv("SSM_TEST_A=/t/a", missing as unknown as typeof fetch)).rejects.toThrow("/t/a");
    const empty = vi.fn(async () => ok(""));
    await expect(loadSsmEnv("SSM_TEST_A=/t/a", empty as unknown as typeof fetch)).rejects.toThrow("empty");
    await expect(loadSsmEnv("garbage", vi.fn() as unknown as typeof fetch)).rejects.toThrow("malformed");
    expect(process.env.SSM_TEST_A).toBeUndefined();
  });
});
