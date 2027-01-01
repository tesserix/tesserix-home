import { afterEach, describe, expect, it, vi } from "vitest";
import { blockedList, DenylistNotConfiguredError, writeDenylist } from "./denylist";

describe("blockedList", () => {
  it("is every caller with an active cut, sorted and unique, without nulls", () => {
    expect(blockedList([{ gatewayActor: "roamie-api-production" }, { gatewayActor: null }, { gatewayActor: "kora-api-production" }, { gatewayActor: "roamie-api-production" }])).toEqual([
      "kora-api-production",
      "roamie-api-production",
    ]);
  });
});

describe("writeDenylist", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("reads the active cuts in the caller's transaction and writes them", async () => {
    const query = vi.fn(async (_sql: string) => [{ gateway_actor: "kora-api-production" }]);
    const put = vi.fn(async () => {});
    await expect(writeDenylist(query as never, put)).resolves.toEqual(["kora-api-production"]);
    expect(query.mock.calls[0][0]).toMatch(/restored_at IS NULL/);
    expect(query.mock.calls[0][0]).toMatch(/switch = 'cut-ai'/);
    expect(put).toHaveBeenCalledWith('["kora-api-production"]');
  });

  it("writes an empty list when nothing is cut", async () => {
    const put = vi.fn(async () => {});
    await writeDenylist((async () => []) as never, put);
    expect(put).toHaveBeenCalledWith("[]");
  });

  it("refuses without a configured parameter, so a cut is never recorded and not applied", async () => {
    vi.stubEnv("BLOCKED_ACTORS_PARAMETER", "");
    await expect(writeDenylist((async () => []) as never)).rejects.toBeInstanceOf(DenylistNotConfiguredError);
  });
});
