import { tesserixQuery } from "@/lib/db/tesserix";
import { assembleSnapshot, type CostInputs, type CostSnapshot } from "./assemble";
import { fetchCostInputs } from "./aws";

/**
 * The Cloud costs page's data: the latest stored snapshot, refreshed from
 * Cost Explorer once it is 6 hours old. A failed refresh shows the previous
 * snapshot (marked stale) rather than nothing; each Cost Explorer read costs
 * money, and the figures change about daily, so a page view never waits on
 * AWS while a fresh snapshot exists.
 */

const STALE_AFTER_MS = 6 * 60 * 60 * 1000;
const KEEP_DAYS = 30;
/** Inside the console server's own timeout, so a hung refresh still leaves time to answer. */
const REFRESH_LIMIT_MS = 10_000;

export type CostSnapshotResult =
  | { state: "not-configured" }
  | { state: "unavailable" }
  | { state: "ok"; snapshot: CostSnapshot; fetchedAt: string; stale: boolean };

export interface SnapshotDeps {
  now: () => Date;
  latest: () => Promise<{ fetchedAt: Date; body: CostSnapshot } | null>;
  save: (body: CostSnapshot, at: Date) => Promise<void>;
  fetch: (now: Date, roleArn: string) => Promise<CostInputs>;
}

const defaultDeps: SnapshotDeps = {
  now: () => new Date(),
  latest: latestSnapshot,
  save: saveSnapshot,
  fetch: fetchCostInputs,
};

export async function getCostSnapshot(deps: SnapshotDeps = defaultDeps): Promise<CostSnapshotResult> {
  const roleArn = process.env.COST_READER_ROLE_ARN;
  if (!roleArn) return { state: "not-configured" };
  const now = deps.now();

  const latest = await deps.latest().catch((cause) => {
    console.warn("[costs] could not read the stored snapshot", { cause: errorName(cause) });
    return null;
  });
  if (latest && now.getTime() - latest.fetchedAt.getTime() < STALE_AFTER_MS) {
    return { state: "ok", snapshot: latest.body, fetchedAt: latest.fetchedAt.toISOString(), stale: false };
  }

  let snapshot: CostSnapshot;
  try {
    snapshot = assembleSnapshot({ now, ...(await withLimit(deps.fetch(now, roleArn), REFRESH_LIMIT_MS)) });
  } catch (cause) {
    console.warn("[costs] Cost Explorer read failed", { cause: errorName(cause) });
    return latest
      ? { state: "ok", snapshot: latest.body, fetchedAt: latest.fetchedAt.toISOString(), stale: true }
      : { state: "unavailable" };
  }
  // A read that cannot be stored is still shown; the next view simply asks AWS again.
  await deps.save(snapshot, now).catch((cause) => {
    console.warn("[costs] could not store the snapshot", { cause: errorName(cause) });
  });
  return { state: "ok", snapshot, fetchedAt: now.toISOString(), stale: false };
}

export async function latestSnapshot(): Promise<{ fetchedAt: Date; body: CostSnapshot } | null> {
  const rows = await tesserixQuery<{ fetched_at: Date | string; body: CostSnapshot }>(
    "SELECT fetched_at, body FROM cloud_cost_snapshots ORDER BY fetched_at DESC LIMIT 1",
  );
  const row = rows[0];
  return row ? { fetchedAt: new Date(row.fetched_at), body: row.body } : null;
}

export async function saveSnapshot(body: CostSnapshot, at: Date): Promise<void> {
  await tesserixQuery("INSERT INTO cloud_cost_snapshots (fetched_at, body) VALUES ($1, $2)", [at, JSON.stringify(body)]);
  await tesserixQuery(`DELETE FROM cloud_cost_snapshots WHERE fetched_at < $1::timestamptz - interval '${KEEP_DAYS} days'`, [at]);
}

function withLimit<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("refresh timed out"), { name: "TimeoutError" })), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : String(error);
}
