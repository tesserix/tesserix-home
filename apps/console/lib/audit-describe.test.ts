import { describe, expect, it } from "vitest";
import type { SourcedAuditEntry } from "./audit";
import { ACTION_VERBS, describeEntry, sentence } from "./audit-describe";

const ORG = "8b6a7a4a-0000-4000-8000-000000000001";
const KEY_ID = "00000000-0000-4000-8000-0000000000aa";
const ME = "a1d33d4a-a0c1-70bf-a494-584c35824eb6";
const actors = new Map([
  [ME, { label: "Mahesh", email: "m@tesserix.app" }],
  ["agent:muse", { label: "Muse" }],
  ["demo@mark8ly.com", { label: "demo@mark8ly.com", email: "demo@mark8ly.com" }],
]);
const keys = new Map([[KEY_ID, "Muse key txk_AbCdEfGh"]]);

const row = (action: string, target?: string, actor = ME, source = "console"): SourcedAuditEntry =>
  ({ id: "r1", actor, action, target, timestamp: "2026-12-14T09:11:59.168Z", source }) as SourcedAuditEntry;

const say = (e: SourcedAuditEntry) => sentence(describeEntry(e, actors, keys));

describe("an audit row in plain words", () => {
  it("names the key a person created, by its label", () => {
    expect(say(row("crm.key.issue", KEY_ID))).toBe("Mahesh created Muse key txk_AbCdEfGh");
    expect(say(row("crm.key.revoke", KEY_ID))).toBe("Mahesh revoked Muse key txk_AbCdEfGh");
  });

  it("says a passkey was added or removed without showing its credential id", () => {
    expect(say(row("auth.passkey.add", "passkey-credential-1"))).toBe("Mahesh added a passkey");
    expect(say(row("auth.passkey.remove", "passkey-credential-1"))).toBe("Mahesh removed a passkey");
  });

  it("links a lead the action touched", () => {
    const d = describeEntry(row("crm.organisation.review", ORG), actors, keys);
    expect(sentence(d)).toBe("Mahesh reviewed a lead");
    expect(d.target).toEqual({ text: "a lead", href: `/platform/crm/${ORG}` });
  });

  it("describes connector writes by agent", () => {
    expect(say(row("crm.connector.add_lead", "Krafty Knots", "agent:muse"))).toBe("Muse added a lead: Krafty Knots");
  });

  it("marks a refusal as a warning and shows the path as text", () => {
    const d = describeEntry(row("capability.refused.surface", "/platform/agent-keys"), actors, keys);
    expect(sentence(d)).toBe("Mahesh was refused access to /platform/agent-keys");
    expect(d.severity).toBe("warning");
    expect(d.target?.href).toBeUndefined();
  });

  it("keeps a product row's own actor and humanises its action", () => {
    expect(say(row("branding.updated", "4757c02a-3dd6-4138-80d0-bb9cbad7b4c7", "demo@mark8ly.com", "mark8ly"))).toBe(
      "demo@mark8ly.com updated branding 4757c02a",
    );
    expect(say(row("product.deleted", undefined, "demo@mark8ly.com", "mark8ly"))).toBe("demo@mark8ly.com deleted product");
  });

  it("never invents a link for a target that is not an id", () => {
    const d = describeEntry(row("crm.organisation.create", "Bondi Baker (not-a-uuid)"), actors, keys);
    expect(d.target).toEqual({ text: "Bondi Baker (not-a-uuid)" });
  });

  it("finds the lead id inside a name-and-id target", () => {
    const d = describeEntry(row("crm.organisation.update", `Bondi Baker (${ORG})`), actors, keys);
    expect(d.target).toEqual({ text: "Bondi Baker", href: `/platform/crm/${ORG}` });
    expect(sentence(d)).toBe("Mahesh edited Bondi Baker");
  });

  it("covers every action the console writes with a hand-written verb", () => {
    for (const action of [
      "crm.organisation.create", "crm.organisation.update", "crm.organisation.delete", "crm.contact.create",
      "crm.contact.update", "crm.contact.erase", "crm.contact.setPrimary", "crm.opportunity.create",
      "crm.opportunity.void", "crm.opportunity.restore", "crm.stage.change", "crm.next_action.set",
      "crm.activity.log", "crm.outreach.dm", "crm.import", "crm.suppression.add", "crm.suppression.remove",
      "crm.template.create", "crm.template.archive", "crm.product.set", "crm.conversion.link",
      "billing.catalog.publish", "billing.catalog.parity.rerun", "billing.catalog.draft.start",
      "billing.catalog.draft.discard", "billing.catalog.draft.amount.set", "billing.promo.create",
      "billing.promo.update", "billing.promo.deactivate", "billing.promo.coupon.mint",
      "billing.tenant.override.mint", "billing.tenant.override.retire", "mark8ly.tenant.purge",
    ]) {
      expect(describeEntry(row(action), actors, keys).verb, action).not.toContain(".");
    }
  });

  it("shows a short id for an actor it could not resolve", () => {
    expect(say(row("crm.import", "leads.csv", "zitadel-386377229942128837"))).toBe(
      "zitadel-386377229942128837 imported leads from leads.csv",
    );
  });
});

describe("review fixes", () => {
  it("links only targets that are a lead's own id", () => {
    for (const action of ["crm.contact.update", "crm.stage.change", "crm.opportunity.void", "crm.outreach.dm", "crm.organisation.delete"]) {
      expect(describeEntry(row(action, ORG), actors, keys).target?.href, action).toBeUndefined();
    }
    for (const action of ["crm.organisation.update", "crm.conversion.link", "crm.connector.update_lead"]) {
      expect(describeEntry(row(action, ORG), actors, keys).target?.href, action).toBe(`/platform/crm/${ORG}`);
    }
  });

  it("reads naturally", () => {
    expect(say(row("crm.suppression.add", "x@y.com"))).toBe("Mahesh added x@y.com to do-not-contact");
    expect(say(row("crm.import", "leads.csv (legitimate_interests)"))).toBe("Mahesh imported leads from leads.csv (legitimate_interests)");
    expect(say(row("capability.refused.surface", "/platform/x"))).toBe("Mahesh was refused access to /platform/x");
    expect(say(row("order.status_changed", undefined, "demo@mark8ly.com", "mark8ly"))).toBe("demo@mark8ly.com changed order status");
  });

  it("says a store was deleted, naming it", () => {
    expect(say(row("mark8ly.tenant.purge", `Acme (mark8ly:${ORG})`))).toBe(
      `Mahesh deleted the store Acme (mark8ly:${ORG})`,
    );
  });

  it("has verbs for the billing entitlement actions", () => {
    for (const action of ["billing.entitlements.seed", "billing.entitlements.seed.refused", "billing.entitlements.parity.run", "billing.catalog.publish.refused"]) {
      expect(ACTION_VERBS[action], action).toBeDefined();
    }
  });
});
