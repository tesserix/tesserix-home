import { describe, expect, it } from "vitest";
import type { SourcedAuditEntry } from "./audit";
import { actionFamily, presentTimeline } from "./audit-present";

const ME = "a1d33d4a-a0c1-70bf-a494-584c35824eb6";
const actors = new Map([
  [ME, { label: "Mahesh" }],
  ["demo@mark8ly.com", { label: "demo@mark8ly.com" }],
]);
const rows: SourcedAuditEntry[] = [
  { id: "c1", source: "console", actor: ME, action: "crm.key.issue", target: "k1", timestamp: "2026-12-14T09:11:59.168Z" },
  { id: "c2", source: "console", actor: ME, action: "capability.refused.surface", target: "/x", timestamp: "2026-12-14T05:00:00Z" },
  { id: "m1", source: "mark8ly", actor: "demo@mark8ly.com", action: "product.deleted", timestamp: "2026-12-14T01:28:32Z" },
] as SourcedAuditEntry[];

describe("presenting the audit timeline", () => {
  it("groups actions into families", () => {
    expect(actionFamily(rows[0])).toBe("keys");
    expect(actionFamily(rows[1])).toBe("refusals");
    expect(actionFamily(rows[2])).toBe("products");
    expect(actionFamily({ ...rows[0], action: "crm.import" })).toBe("crm");
    expect(actionFamily({ ...rows[0], action: "billing.promo.create" })).toBe("billing");
  });

  it("describes every row and offers each person present as a filter option", () => {
    const out = presentTimeline(rows, actors, new Map([["k1", "Muse key txk_x"]]), {});
    expect(out.entries).toHaveLength(3);
    expect(out.described.c1.target?.text).toBe("Muse key txk_x");
    expect(out.actorOptions).toEqual([
      { value: "demo@mark8ly.com", label: "demo@mark8ly.com" },
      { value: ME, label: "Mahesh" },
    ]);
  });

  it("filters by person and by family", () => {
    expect(presentTimeline(rows, actors, new Map(), { actor: ME }).entries.map((e) => e.id)).toEqual(["c1", "c2"]);
    expect(presentTimeline(rows, actors, new Map(), { action: "refusals" }).entries.map((e) => e.id)).toEqual(["c2"]);
    expect(presentTimeline(rows, actors, new Map(), { actor: "nobody" }).entries).toEqual([]);
  });

  it("keeps a person in the filter options even when another filter hides their rows", () => {
    const out = presentTimeline(rows, actors, new Map(), { action: "products" });
    expect(out.actorOptions.map((o) => o.label)).toContain("Mahesh");
  });
});
