import type { SourcedAuditEntry } from "./audit";

/**
 * One audit row as plain words: "Mahesh created Muse key txk_…", "Muse added a
 * lead: Krafty Knots". Pure — the caller resolves actors and key labels first
 * (`audit-actors.ts`, `keyLabels`). Rows are never rewritten; this is display.
 * An action this file does not know still renders, humanised.
 */

export interface ActorLabelLike {
  label: string;
}

export interface DescribedEntry {
  actor: string;
  verb: string;
  target?: { text: string; href?: string };
  severity?: "warning";
}

/** Hand-written verbs for every action the console writes. */
export const ACTION_VERBS: Readonly<Record<string, string>> = {
  "crm.organisation.create": "added",
  "crm.organisation.update": "edited",
  "crm.organisation.delete": "deleted",
  "crm.organisation.review": "reviewed",
  "crm.contact.create": "added a contact to",
  "crm.contact.update": "edited a contact on",
  "crm.contact.erase": "erased a contact from",
  "crm.contact.setPrimary": "changed the primary contact on",
  "crm.opportunity.create": "opened a deal on",
  "crm.opportunity.void": "voided a deal on",
  "crm.opportunity.restore": "restored a deal on",
  "crm.stage.change": "moved a deal's stage on",
  "crm.next_action.set": "scheduled a follow-up on",
  "crm.activity.log": "logged activity on",
  "crm.outreach.dm": "sent a DM to",
  "crm.import": "imported leads",
  "crm.suppression.add": "added to do-not-contact",
  "crm.suppression.remove": "removed from do-not-contact",
  "crm.template.create": "created a DM template",
  "crm.template.archive": "archived a DM template",
  "crm.product.set": "set the product on",
  "crm.conversion.link": "linked a conversion to",
  "crm.key.issue": "created",
  "crm.key.revoke": "revoked",
  "crm.connector.search_leads": "searched leads",
  "crm.connector.add_lead": "added a lead:",
  "crm.connector.update_lead": "updated a lead via the connector:",
  "crm.connector.log_activity": "logged activity via the connector on",
  "crm.connector.review_lead": "reviewed a lead via the connector:",
  "billing.catalog.publish": "published the plan catalog",
  "billing.catalog.parity.rerun": "re-ran the catalog parity check",
  "billing.catalog.draft.start": "started a catalog draft",
  "billing.catalog.draft.discard": "discarded a catalog draft",
  "billing.catalog.draft.amount.set": "set a price in the catalog draft",
  "billing.promo.create": "created a promo code",
  "billing.promo.update": "edited a promo code",
  "billing.promo.deactivate": "deactivated a promo code",
  "billing.promo.coupon.mint": "issued a promo coupon",
  "billing.tenant.override.mint": "granted a tenant price override",
  "billing.tenant.override.retire": "retired a tenant price override",
};

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const LEAD_ACTIONS = /^crm\.(organisation|contact|opportunity|stage|next_action|activity|outreach|product|conversion|connector)\./;

/** `branding.updated` → "updated branding"; `a.b_c` → "a b c". */
function humanise(action: string): string {
  const parts = action.split(".").map((p) => p.replace(/[_-]+/g, " "));
  const last = parts[parts.length - 1];
  if (parts.length > 1 && /ed$/.test(last)) return [last, ...parts.slice(0, -1)].join(" ");
  return parts.join(" ");
}

function verbFor(action: string): string {
  if (ACTION_VERBS[action]) return ACTION_VERBS[action];
  if (action.startsWith("capability.refused")) return "was refused";
  return humanise(action);
}

function targetFor(
  action: string,
  raw: string | undefined,
  keys: ReadonlyMap<string, string>,
): DescribedEntry["target"] {
  if (!raw) return undefined;
  // An organisation's target before it has an id is its name.
  if (action.startsWith("crm.organisation.") && !UUID.test(raw)) return { text: raw };
  if (action.startsWith("crm.key.")) return { text: keys.get(raw) ?? `a key (${raw.slice(0, 8)})` };
  const id = raw.match(UUID)?.[0];
  if (id && LEAD_ACTIONS.test(action)) {
    const name = raw.replace(id, "").replace(/[()\s]+$/, "").trim();
    return { text: name || "a lead", href: `/platform/crm/${id}` };
  }
  // A bare id from a product: shortened, never a guessed link.
  if (id && raw === id) return { text: id.slice(0, 8) };
  return { text: raw };
}

export function describeEntry(
  entry: SourcedAuditEntry,
  actors: ReadonlyMap<string, ActorLabelLike>,
  keys: ReadonlyMap<string, string>,
): DescribedEntry {
  const described: DescribedEntry = {
    actor: actors.get(entry.actor)?.label ?? entry.actor,
    verb: verbFor(entry.action),
    target: targetFor(entry.action, entry.target ?? undefined, keys),
  };
  if (entry.action.startsWith("capability.refused")) described.severity = "warning";
  return described;
}

/** The headline as one string (tests, screen readers, filters). */
export function sentence(d: DescribedEntry): string {
  return [d.actor, d.verb, d.target?.text].filter(Boolean).join(" ");
}
