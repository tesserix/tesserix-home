import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CostSnapshot } from "./assemble";
import { getCostSnapshot, type SnapshotDeps } from "./snapshot";

const NOW = new Date("2026-12-15T12:00:00Z");
const body = (generatedAt: string) => ({ generatedAt, months: [], currentMonth: "2026-12" }) as unknown as CostSnapshot;
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

function deps(latest: { fetchedAt: Date; body: CostSnapshot } | null, fetch: SnapshotDeps["fetch"]) {
  return {
    now: () => NOW,
    latest: vi.fn(async () => latest),
    save: vi.fn(async () => {}),
    fetch: vi.fn(fetch),
  };
}
const inputs = async () => ({ usage: [], credits: [], forecast: null, accounts: [] });

beforeEach(() => vi.stubEnv("COST_READER_ROLE_ARN", "arn:aws:iam::329930151578:role/tesserix-console-cost-reader"));
afterEach(() => vi.unstubAllEnvs());

describe("getCostSnapshot", () => {
  it("returns a fresh snapshot without asking AWS", async () => {
    const d = deps({ fetchedAt: hoursAgo(5), body: body("fresh") }, inputs);
    await expect(getCostSnapshot(d)).resolves.toEqual({
      state: "ok",
      snapshot: body("fresh"),
      fetchedAt: hoursAgo(5).toISOString(),
      stale: false,
    });
    expect(d.fetch).not.toHaveBeenCalled();
  });

  it("refreshes a snapshot older than 6 hours and stores it", async () => {
    const d = deps({ fetchedAt: hoursAgo(7), body: body("old") }, inputs);
    const out = await getCostSnapshot(d);
    expect(out).toMatchObject({ state: "ok", stale: false, fetchedAt: NOW.toISOString() });
    expect(d.save).toHaveBeenCalledTimes(1);
    expect((d.save.mock.calls[0] as unknown[])[0]).toMatchObject({ generatedAt: NOW.toISOString() });
  });

  it("shows the previous snapshot, marked stale, when a refresh fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const d = deps({ fetchedAt: hoursAgo(30), body: body("old") }, async () => {
      throw Object.assign(new Error("denied"), { name: "AccessDenied" });
    });
    await expect(getCostSnapshot(d)).resolves.toEqual({
      state: "ok",
      snapshot: body("old"),
      fetchedAt: hoursAgo(30).toISOString(),
      stale: true,
    });
    expect(d.save).not.toHaveBeenCalled();
  });

  it("is unavailable when a refresh fails and there is nothing to show", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const d = deps(null, async () => {
      throw new Error("down");
    });
    await expect(getCostSnapshot(d)).resolves.toEqual({ state: "unavailable" });
  });

  it("is not configured without the role, and asks nobody", async () => {
    vi.stubEnv("COST_READER_ROLE_ARN", "");
    const d = deps({ fetchedAt: hoursAgo(1), body: body("x") }, inputs);
    await expect(getCostSnapshot(d)).resolves.toEqual({ state: "not-configured" });
    expect(d.latest).not.toHaveBeenCalled();
    expect(d.fetch).not.toHaveBeenCalled();
  });

  it("gives up on a refresh that hangs, and shows the previous snapshot", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const d = deps({ fetchedAt: hoursAgo(8), body: body("old") }, () => new Promise(() => {}));
    const pending = getCostSnapshot(d);
    await vi.advanceTimersByTimeAsync(10_001);
    await expect(pending).resolves.toMatchObject({ state: "ok", stale: true });
    vi.useRealTimers();
  });

  it("still shows a fresh read when storing it fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const d = deps(null, inputs);
    d.save.mockRejectedValueOnce(new Error("db down"));
    await expect(getCostSnapshot(d)).resolves.toMatchObject({ state: "ok", stale: false });
  });
});
