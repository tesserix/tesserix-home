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
}

// numeric arrives as a string from pg.
const money = (v: string | number | null) => (v === null ? null : Number(v));

/** Client apps first, then Tesserix apps; each group by id, so an app's environments sit together. */
export async function listBillingApps(): Promise<BillingApp[]> {
  const rows = await tesserixQuery<Row>(
    `SELECT id, name, kind, client_name, account_id, cost_key, ai_product, production, ai_cap_usd, hosting_fee_usd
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
  }));
}
