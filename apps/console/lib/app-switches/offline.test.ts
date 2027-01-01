import { describe, expect, it, vi } from "vitest";
import { CloudFrontKeyValueStoreClient, DescribeKeyValueStoreCommand } from "@aws-sdk/client-cloudfront-keyvaluestore";
import { PlatformApiError } from "@/lib/platform-api-error";
import type { MaintenanceState } from "@/lib/maintenance";
import { OFFLINE_KEY, OfflineRefused, offlineDriver, type OfflineDeps } from "./offline";

const ARN = "arn:aws:cloudfront::326820228159:key-value-store/23f9aeef-dabf-4539-91f9-eb3d9344cfc4";

function kvDeps(send: (command: { constructor: { name: string }; input: unknown }) => Promise<unknown>): OfflineDeps {
  return { kv: async () => ({ send }) as never, fetchMaintenance: vi.fn(), putMaintenance: vi.fn() };
}

const off: MaintenanceState = { active: false, surfaces: [], message: null, ends_at: null, updated_at: null };
const ours: MaintenanceState = {
  active: true,
  surfaces: ["storefront", "admin", "onboarding"],
  message: "Temporarily unavailable.",
  ends_at: null,
  updated_at: "2027-01-01T00:00:00Z",
};

function maintenanceDeps(state: MaintenanceState) {
  const put = vi.fn(async () => state);
  const deps: OfflineDeps = {
    kv: vi.fn(),
    fetchMaintenance: vi.fn(async () => ({ maintenance: state, history: [] })),
    putMaintenance: put,
  };
  return { deps, put };
}

describe("the KeyValueStore driver", () => {
  it("sets the offline key with the store's ETag", async () => {
    const sent: [string, unknown][] = [];
    const driver = offlineDriver(ARN, "326820228159", kvDeps(async (c) => {
      sent.push([c.constructor.name, c.input]);
      return { ETag: "E1" };
    }));
    await driver.takeOffline();
    expect(OFFLINE_KEY).toBe("tesserix:offline");
    expect(sent).toEqual([
      ["DescribeKeyValueStoreCommand", { KvsARN: ARN }],
      ["PutKeyCommand", { KvsARN: ARN, Key: "tesserix:offline", Value: "1", IfMatch: "E1" }],
    ]);
  });

  it("deletes the key on restore", async () => {
    const sent: string[] = [];
    const driver = offlineDriver(ARN, "326820228159", kvDeps(async (c) => (sent.push(c.constructor.name), { ETag: "E2" })));
    expect(await driver.restore()).toBe("cleared");
    expect(sent).toEqual(["DescribeKeyValueStoreCommand", "DeleteKeyCommand"]);
  });

  it("treats an already-deleted key as restored", async () => {
    const driver = offlineDriver(ARN, "326820228159", kvDeps(async (c) => {
      if (c.constructor.name === "DeleteKeyCommand") throw Object.assign(new Error("gone"), { name: "ResourceNotFoundException" });
      return { ETag: "E3" };
    }));
    expect(await driver.restore()).toBe("cleared");
  });

  it("refuses on a concurrent change instead of retrying", async () => {
    const driver = offlineDriver(ARN, "326820228159", kvDeps(async (c) => {
      if (c.constructor.name === "PutKeyCommand") throw Object.assign(new Error("etag"), { name: "ConflictException" });
      return { ETag: "E1" };
    }));
    await expect(driver.takeOffline()).rejects.toEqual(new OfflineRefused("The site's switch changed at the same moment. Try again."));
  });

  it("names the store and account in its description", () => {
    expect(offlineDriver(ARN, "326820228159", kvDeps(async () => ({}))).describe()).toBe(
      "Show the unavailable page (CloudFront KeyValueStore in account 326820228159)",
    );
  });

  it("signs with SigV4A without the CRT", async () => {
    let headers: Record<string, string> = {};
    const client = new CloudFrontKeyValueStoreClient({
      region: "us-east-1",
      credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" },
      requestHandler: {
        handle: async (request: { headers: Record<string, string> }) => {
          headers = request.headers;
          throw new Error("stop after signing");
        },
      } as never,
    });
    await import("./offline");
    await expect(client.send(new DescribeKeyValueStoreCommand({ KvsARN: ARN }))).rejects.toThrow("stop after signing");
    expect(headers["x-amz-region-set"]).toBe("*");
    expect(headers.authorization).toMatch(/^AWS4-ECDSA-P256-SHA256 /);
  });
});

describe("the maintenance driver", () => {
  const target = "maintenance:mark8ly:production";

  it("turns on maintenance for every surface", async () => {
    const { deps, put } = maintenanceDeps(off);
    await offlineDriver(target, "838547582458", deps).takeOffline();
    expect(put).toHaveBeenCalledWith("mark8ly", "production", {
      active: true,
      surfaces: ["storefront", "admin", "onboarding"],
      message: "Temporarily unavailable.",
      ends_at: null,
    });
  });

  it("refuses when maintenance is already on", async () => {
    const { deps, put } = maintenanceDeps({ ...ours, message: "Upgrading the database" });
    await expect(offlineDriver(target, "838547582458", deps).takeOffline()).rejects.toEqual(
      new OfflineRefused("mark8ly is already in maintenance. Use the Maintenance page."),
    );
    expect(put).not.toHaveBeenCalled();
  });

  it("turns maintenance off on restore when it is still what Offline set", async () => {
    const { deps, put } = maintenanceDeps(ours);
    expect(await offlineDriver(target, "838547582458", deps).restore()).toBe("cleared");
    expect(put).toHaveBeenCalledWith("mark8ly", "production", { active: false, surfaces: [], message: null, ends_at: null });
  });

  it("leaves maintenance someone changed since", async () => {
    const { deps, put } = maintenanceDeps({ ...ours, surfaces: ["admin"] });
    expect(await offlineDriver(target, "838547582458", deps).restore()).toBe("changed-since");
    expect(put).not.toHaveBeenCalled();
  });

  it("adopts maintenance Offline itself set earlier (a timed-out attempt)", async () => {
    const { deps, put } = maintenanceDeps(ours);
    await offlineDriver(target, "838547582458", deps).takeOffline();
    expect(put).not.toHaveBeenCalled();
  });

  it("explains a missing manage-maintenance in words that fit restore too", async () => {
    const { deps } = maintenanceDeps(ours);
    deps.putMaintenance = vi.fn(async () => {
      throw new PlatformApiError("maintenance update: forbidden", 403);
    });
    await expect(offlineDriver(target, "838547582458", deps).restore()).rejects.toEqual(
      new OfflineRefused("Changing mark8ly's maintenance also needs manage-maintenance."),
    );
  });

  it("explains a missing manage-maintenance", async () => {
    const { deps } = maintenanceDeps(off);
    deps.putMaintenance = vi.fn(async () => {
      throw new PlatformApiError("maintenance update: forbidden", 403);
    });
    await expect(offlineDriver(target, "838547582458", deps).takeOffline()).rejects.toEqual(
      new OfflineRefused("Changing mark8ly's maintenance also needs manage-maintenance."),
    );
  });

  it("describes what it will do", () => {
    expect(offlineDriver(target, "838547582458", maintenanceDeps(off).deps).describe()).toBe(
      "Turn on mark8ly's production maintenance for storefront, admin and onboarding",
    );
  });
});

it("refuses a target it doesn't know", () => {
  expect(() => offlineDriver("https://example.test", "1", maintenanceDeps(off).deps)).toThrow(/unknown offline target/);
});

describe("offlineDrift", () => {
  it("names offline apps whose maintenance was turned off elsewhere", async () => {
    const { offlineDrift } = await import("./offline");
    const fetch = vi.fn(async (_p: string, env: string) => ({ maintenance: env === "production" ? off : ours }));
    const drift = await offlineDrift(
      [
        { appId: "mark8ly-production", switch: "offline" },
        { appId: "mark8ly-development", switch: "offline" },
        { appId: "mark8ly-production", switch: "cut-ai" },
        { appId: "yes-hospital", switch: "offline" },
      ],
      { "mark8ly-production": "maintenance:mark8ly:production", "mark8ly-development": "maintenance:mark8ly:development", "yes-hospital": ARN },
      fetch,
    );
    expect(drift).toEqual(["mark8ly-production"]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("assumes no drift when maintenance can't be read", async () => {
    const { offlineDrift } = await import("./offline");
    const drift = await offlineDrift([{ appId: "m", switch: "offline" }], { m: "maintenance:mark8ly:production" }, async () => {
      throw new Error("down");
    });
    expect(drift).toEqual([]);
  });
});
