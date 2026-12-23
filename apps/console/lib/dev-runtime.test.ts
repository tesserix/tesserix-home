import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DevRuntimeUnavailableError, dispatchDevRuntime, recentDevRuntimeRuns } from "./dev-runtime";

const ok = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });

beforeEach(() => vi.stubEnv("GITHUB_DEV_RUNTIME_TOKEN", "test-token"));
afterEach(() => vi.unstubAllEnvs());

describe("dispatchDevRuntime", () => {
  it("dispatches mark8ly's workflow on main with the action", async () => {
    const fetchImpl = vi.fn(async () => ok(204));
    await dispatchDevRuntime("stop", fetchImpl as unknown as typeof fetch);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.github.com/repos/tesserix/mark8ly/actions/workflows/dev-sleep.yml/dispatches");
    expect(JSON.parse(String(init.body))).toEqual({ ref: "main", inputs: { action: "stop" } });
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer test-token");
  });

  it("fails on anything but 204", async () => {
    await expect(dispatchDevRuntime("start", (async () => ok(422, {})) as unknown as typeof fetch)).rejects.toThrow("HTTP 422");
  });

  it("refuses without a token and calls nothing", async () => {
    vi.stubEnv("GITHUB_DEV_RUNTIME_TOKEN", "");
    const fetchImpl = vi.fn();
    await expect(dispatchDevRuntime("start", fetchImpl as unknown as typeof fetch)).rejects.toBeInstanceOf(DevRuntimeUnavailableError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("recentDevRuntimeRuns", () => {
  it("keeps manual and scheduled runs only", async () => {
    const run = (event: string, title: string) => ({
      display_title: title, event, status: "completed", conclusion: "success",
      created_at: "2026-12-24T01:00:00Z", html_url: `https://github.com/x/${title}`,
    });
    const fetchImpl = async () => ok(200, {
      workflow_runs: [run("workflow_dispatch", "stop"), run("push", "Check development controls"), run("schedule", "Scheduled Sydney overnight shutdown")],
    });
    const runs = await recentDevRuntimeRuns(fetchImpl as unknown as typeof fetch);
    expect(runs.map((r) => [r.title, r.scheduled])).toEqual([["stop", false], ["Scheduled Sydney overnight shutdown", true]]);
  });
});
