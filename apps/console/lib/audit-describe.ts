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
  "crm.import": "imported leads from",
  "crm.suppression.add": "added {target} to do-not-contact",
  "crm.suppression.remove": "removed {target} from do-not-contact",
  "crm.template.create": "created a DM template",
  "crm.template.archive": "archived a DM template",
  "crm.product.set": "set the product on",
  "crm.conversion.link": "linked a conversion to",
  "crm.key.issue": "created",
  "crm.key.revoke": "revoked",
  "auth.passkey.add": "added a passkey",
  "auth.passkey.remove": "removed a passkey",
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
  "mark8ly.tenant.purge": "deleted the store {target}",
  "billing.catalog.publish.refused": "was refused publishing the plan catalog",
  "billing.entitlements.seed": "seeded plan entitlements",
  "billing.entitlements.seed.refused": "was refused seeding plan entitlements",
  "billing.entitlements.parity.run": "ran the entitlements parity check",
};

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const LEAD_ACTIONS = /^crm\.(organisation|contact|opportunity|stage|next_action|activity|outreach|product|conversion|connector)\./;
/** Actions whose recorded id IS the lead's (organisation) id, so a link lands.
 *  Contact and deal actions record their own id; a deleted lead has no page. */
const LINKS_TO_LEAD = /^crm\.(organisation\.(create|update|review)|conversion\.link|connector\.)/;

/** `branding.updated` → "updated branding"; `order.status_changed` → "changed order status". */
function humanise(action: string): string {
  const parts = action.split(".").flatMap((p) => p.split(/[_-]+/));
  const verbAt = parts.findIndex((p, i) => i > 0 && /ed$/.test(p));
  if (verbAt < 0) return parts.join(" ");
  const verb = parts[verbAt];
  return [verb, ...parts.filter((_, i) => i !== verbAt)].join(" ");
}

function verbFor(action: string): string {
  if (ACTION_VERBS[action]) return ACTION_VERBS[action];
  if (action.startsWith("capability.refused")) return "was refused access to";
  return humanise(action);
}

function targetFor(
  action: string,
  raw: string | undefined,
  keys: ReadonlyMap<string, string>,
): DescribedEntry["target"] {
  // A passkey's credential id means nothing to a reader; the verb says it all.
  if (!raw || action.startsWith("auth.passkey.")) return undefined;
  // An organisation's target before it has an id is its name.
  if (action.startsWith("crm.organisation.") && !UUID.test(raw)) return { text: raw };
  if (action.startsWith("crm.key.")) return { text: keys.get(raw) ?? `a key (${raw.slice(0, 8)})` };
  const id = raw.match(UUID)?.[0];
  if (id && LEAD_ACTIONS.test(action)) {
    const name = raw.replace(id, "").replace(/[()\s]+$/, "").trim();
    if (LINKS_TO_LEAD.test(action)) return { text: name || "a lead", href: `/platform/crm/${id}` };
    return { text: name || "a lead" };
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
  let verb = verbFor(entry.action);
  let target = targetFor(entry.action, entry.target ?? undefined, keys);
  // A verb with a {target} slot carries the target inside it.
  if (verb.includes("{target}")) {
    verb = verb.replace("{target}", target?.text ?? "an entry");
    target = undefined;
  }
  const described: DescribedEntry = { actor: actors.get(entry.actor)?.label ?? entry.actor, verb, target };
  if (entry.action.startsWith("capability.refused")) described.severity = "warning";
  return described;
}

/** The headline as one string (tests, screen readers, filters). */
export function sentence(d: DescribedEntry): string {
  return [d.actor, d.verb, d.target?.text].filter(Boolean).join(" ");
}
