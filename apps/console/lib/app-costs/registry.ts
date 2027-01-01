import { tesserixQuery } from "@/lib/db/tesserix";

/** One app on the Billing page, from `billing_apps` (migration-seeded; never edited from the console). */
export interface BillingApp {
  readonly id: string;
  readonly name: string;
  readonly kind: "client" | "tesserix";
  readonly clientName: string | null;
  readonly accountId: string;
  /** The `sst:app` tag Cloud costs groups by; null for an untagged app. */
  readonly costKey: string | null;
  /** The product key in the AI gateway's usage; null = the app uses no AI. */
  readonly aiProduct: string | null;
  /** Production apps need type-to-confirm before a switch. */
  readonly production: boolean;
  readonly aiCapUsd: number | null;
  readonly hostingFeeUsd: number | null;
  /** The app's caller name at agentgateway; null = no AI caller, so no Cut AI. */
  readonly gatewayActor: string | null;
  /** A CloudFront KeyValueStore ARN or `maintenance:<product>:<environment>`; null = Offline not wired. */
  readonly offlineTarget: string | null;
  /** `lambda:<sst:app>:<sst:stage>` or `dev-runtime:<product>`; null = Stop spend not wired. */
  readonly stopTarget: string | null;
}

/** An unrestored row of `billing_switches`. */
export type SwitchKind = "cut-ai" | "offline" | "stop-spend";

/** One resource's outcome in a stop or restore. */
export interface SwitchStep {
  readonly name: string;
  readonly ok: boolean;
  readonly detail?: string;
}

export interface ActiveSwitch {
  readonly appId: string;
  readonly switch: SwitchKind;
  readonly actor: string;
  readonly reason: string;
  readonly appliedAt: string;
  /** `applying` until the steps' outcome is recorded; `partial` when a step failed. */
  readonly state: "on" | "partial" | "applying";
  readonly steps: readonly SwitchStep[];
}

interface Row {
  id: string;
  name: string;
  kind: "client" | "tesserix";
  client_name: string | null;
  account_id: string;
  cost_key: string | null;
  ai_product: string | null;
  production: boolean;
  ai_cap_usd: string | number | null;
  hosting_fee_usd: string | number | null;
  gateway_actor: string | null;
  offline_target: string | null;
  stop_target: string | null;
}

// numeric arrives as a string from pg.
const money = (v: string | number | null) => (v === null ? null : Number(v));

/** Client apps first, then Tesserix apps; each group by id, so an app's environments sit together. */
export async function listBillingApps(): Promise<BillingApp[]> {
  const rows = await tesserixQuery<Row>(
    `SELECT id, name, kind, client_name, account_id, cost_key, ai_product, production, ai_cap_usd, hosting_fee_usd, gateway_actor, offline_target, stop_target
       FROM billing_apps
      ORDER BY (kind = 'client') DESC, id`,
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    kind: r.kind,
    clientName: r.client_name,
    accountId: r.account_id,
    costKey: r.cost_key,
    aiProduct: r.ai_product,
    production: r.production,
    aiCapUsd: money(r.ai_cap_usd),
    hostingFeeUsd: money(r.hosting_fee_usd),
    gatewayActor: r.gateway_actor,
    offlineTarget: r.offline_target,
    stopTarget: r.stop_target,
  }));
}

export async function listActiveSwitches(): Promise<ActiveSwitch[]> {
  const rows = await tesserixQuery<{
    app_id: string;
    switch: SwitchKind;
    actor: string;
    reason: string;
    applied_at: Date;
    state: ActiveSwitch["state"];
    steps: SwitchStep[];
  }>(
    `SELECT app_id, switch, actor, reason, applied_at, state, steps FROM billing_switches WHERE restored_at IS NULL ORDER BY applied_at, switch`,
  );
  return rows.map((r) => ({
    appId: r.app_id,
    switch: r.switch,
    actor: r.actor,
    reason: r.reason,
    appliedAt: new Date(r.applied_at).toISOString(),
    state: r.state,
    steps: r.steps,
  }));
}
