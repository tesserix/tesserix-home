// The Billing page's Offline switch (docs/superpowers/plans/2027-01-01-billing-kill-switches-3.md).
// An app's offline_target picks the driver: a CloudFront KeyValueStore the site's
// viewer-request function reads, or a product's maintenance mode.
import "@aws-sdk/signature-v4a"; // KeyValueStore requests are SigV4A-signed; this registers the JS signer (no CRT).
import {
  CloudFrontKeyValueStoreClient,
  DeleteKeyCommand,
  DescribeKeyValueStoreCommand,
  PutKeyCommand,
} from "@aws-sdk/client-cloudfront-keyvaluestore";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import {
  MAINTENANCE_ENVIRONMENTS,
  MAINTENANCE_SURFACES,
  listSurfaces,
  type MaintenanceEnvironment,
  type MaintenanceChangeRequest,
  type MaintenanceState,
} from "@/lib/maintenance";
import { PlatformApiError } from "@/lib/platform-api-error";

/** The key the site's viewer-request function checks (yes-hospital infra/aws/offline.ts). */
export const OFFLINE_KEY = "tesserix:offline";
const OFFLINE_MESSAGE = "Temporarily unavailable.";
const SWITCH_ROLE = (accountId: string) => `arn:aws:iam::${accountId}:role/tesserix-console-switch`;

/** A refusal the operator can act on; its message is shown as is. */
export class OfflineRefused extends Error {}

export interface OfflineDriver {
  describe(): string;
  takeOffline(): Promise<void>;
  /** "changed-since": maintenance someone else changed, left on. */
  restore(): Promise<"cleared" | "changed-since">;
}

type KvClient = Pick<CloudFrontKeyValueStoreClient, "send">;

export interface OfflineDeps {
  kv(accountId: string): Promise<KvClient>;
  fetchMaintenance(product: string, env: MaintenanceEnvironment): Promise<{ maintenance: MaintenanceState }>;
  putMaintenance(product: string, env: MaintenanceEnvironment, change: MaintenanceChangeRequest): Promise<MaintenanceState>;
}

const requestHandler = { connectionTimeout: 3_000, requestTimeout: 8_000 };

const defaultDeps: OfflineDeps = {
  async kv(accountId) {
    const res = await new STSClient({ requestHandler }).send(
      new AssumeRoleCommand({ RoleArn: SWITCH_ROLE(accountId), RoleSessionName: "tesserix-console-switch", DurationSeconds: 900 }),
    );
    const c = res.Credentials;
    if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) throw new Error("offline: AssumeRole returned no credentials");
    return new CloudFrontKeyValueStoreClient({
      region: "us-east-1",
      credentials: { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken },
      requestHandler,
    });
  },
  fetchMaintenance: (...a) => import("@/lib/platform-api").then((m) => m.fetchMaintenance(...a)),
  putMaintenance: (...a) => import("@/lib/platform-api").then((m) => m.putMaintenance(...a)),
};

const KV = /^arn:aws:cloudfront::\d{12}:key-value-store\/[0-9a-f-]+$/;
const MAINTENANCE = /^maintenance:([a-z0-9-]+):(production|development)$/;

export function offlineDriver(target: string, accountId: string, deps: OfflineDeps = defaultDeps): OfflineDriver {
  if (KV.test(target)) return kvDriver(target, accountId, deps);
  const m = MAINTENANCE.exec(target);
  if (m && (MAINTENANCE_ENVIRONMENTS as readonly string[]).includes(m[2])) {
    return maintenanceDriver(m[1], m[2] as MaintenanceEnvironment, deps);
  }
  throw new Error(`offline: unknown offline target ${JSON.stringify(target)}`);
}

function kvDriver(arn: string, accountId: string, deps: OfflineDeps): OfflineDriver {
  // Every write needs the store's current ETag; a concurrent write makes it stale.
  async function withEtag(write: (client: KvClient, etag: string) => Promise<unknown>) {
    const client = await deps.kv(accountId);
    const { ETag } = await client.send(new DescribeKeyValueStoreCommand({ KvsARN: arn }));
    try {
      await write(client, ETag ?? "");
    } catch (cause) {
      if ((cause as Error).name === "ConflictException") {
        throw new OfflineRefused("The site's switch changed at the same moment. Try again.");
      }
      throw cause;
    }
  }
  return {
    describe: () => `Show the unavailable page (CloudFront KeyValueStore in account ${accountId})`,
    takeOffline: () =>
      withEtag((c, etag) => c.send(new PutKeyCommand({ KvsARN: arn, Key: OFFLINE_KEY, Value: "1", IfMatch: etag }))),
    async restore() {
      try {
        await withEtag((c, etag) => c.send(new DeleteKeyCommand({ KvsARN: arn, Key: OFFLINE_KEY, IfMatch: etag })));
      } catch (cause) {
        // Already gone: the site is serving, which is what Restore wants.
        if ((cause as Error).name !== "ResourceNotFoundException") throw cause;
      }
      return "cleared";
    },
  };
}

function maintenanceDriver(product: string, env: MaintenanceEnvironment, deps: OfflineDeps): OfflineDriver {
  const forbidden = (cause: unknown) => {
    if (cause instanceof PlatformApiError && cause.status === 403) {
      return new OfflineRefused(`Changing ${product}'s maintenance also needs manage-maintenance.`);
    }
    return cause;
  };
  const isOurs = (s: MaintenanceState) =>
    s.active &&
    s.message === OFFLINE_MESSAGE &&
    s.surfaces.length === MAINTENANCE_SURFACES.length &&
    MAINTENANCE_SURFACES.every((x) => s.surfaces.includes(x));
  return {
    describe: () => `Turn on ${product}'s ${env} maintenance for ${listSurfaces(MAINTENANCE_SURFACES)}`,
    async takeOffline() {
      const { maintenance } = await deps.fetchMaintenance(product, env);
      // Ours already (an earlier attempt's PUT landed but its commit didn't): adopt it, so a retry can record it.
      if (isOurs(maintenance)) return;
      if (maintenance.active) throw new OfflineRefused(`${product} is already in maintenance. Use the Maintenance page.`);
      await deps
        .putMaintenance(product, env, { active: true, surfaces: [...MAINTENANCE_SURFACES], message: OFFLINE_MESSAGE, ends_at: null })
        .catch((c) => {
          throw forbidden(c);
        });
    },
    async restore() {
      const { maintenance } = await deps.fetchMaintenance(product, env);
      if (!maintenance.active) return "cleared";
      if (!isOurs(maintenance)) return "changed-since";
      await deps.putMaintenance(product, env, { active: false, surfaces: [], message: null, ends_at: null }).catch((c) => {
        throw forbidden(c);
      });
      return "cleared";
    },
  };
}

/**
 * Offline apps whose maintenance someone turned off on the Maintenance page, so the
 * app serves while its switch row still says Offline. A read failure counts as no drift.
 */
export async function offlineDrift(
  switches: readonly { appId: string; switch: string }[],
  targets: Readonly<Record<string, string | null>>,
  fetch: OfflineDeps["fetchMaintenance"] = defaultDeps.fetchMaintenance,
): Promise<string[]> {
  const checks = switches
    .filter((s) => s.switch === "offline")
    .map((s) => ({ appId: s.appId, m: MAINTENANCE.exec(targets[s.appId] ?? "") }))
    .filter((c): c is { appId: string; m: RegExpExecArray } => c.m !== null);
  const off = await Promise.all(
    checks.map(({ appId, m }) =>
      fetch(m[1], m[2] as MaintenanceEnvironment).then(
        (r) => (r.maintenance.active ? null : appId),
        () => null,
      ),
    ),
  );
  return off.filter((id): id is string => id !== null);
}
