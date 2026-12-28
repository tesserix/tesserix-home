import { indiaExample } from "../vending-profit";
import { loadPlans, savePlan } from "./vending";
import { newMonth } from "../vending-revenue";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it, vi } from "vitest";
import { loadRevenue, saveRevenue, loadChecklists, saveChecklist, recordSurvey, recentSurveys } from "./vending";
import { checklistSchema, tasks } from "../vending";

const db = new PGlite();
vi.mock("./tesserix", () => ({
  tesserixQuery: async (sql: string, params: unknown[]) => (await db.query(sql, params)).rows,
}));

const draft = {
  id: "ace121d4-f255-44f9-a2df-53471b6db8ad", revision: 0,
  customer: "Green Gym", site: "Lobby", items: {},
};

it("keeps sites separate and rejects stale updates and duplicate creates", async () => {
  try {
    const migration = readFileSync(new URL("../../../../platform-api/migrations/0069_vending_checklists.sql", import.meta.url), "utf8");
    await db.exec(migration);
    await db.exec(migration);
    const revenue = readFileSync(new URL("../../../../platform-api/migrations/0070_vending_revenue.sql", import.meta.url), "utf8");
    await db.exec(revenue);
    await db.exec(revenue);
    const migration71 = readFileSync(new URL("../../../../platform-api/migrations/0071_vending_profit_plans.sql", import.meta.url), "utf8");
    await db.exec(migration71);
    await db.exec(migration71);
    const forecast = { currency: "INR" as const, month: "2026-11", region: "Odisha", revision: 0,
      plan: indiaExample, machines: 3, months: 6, includePurchase: true };
    await savePlan(forecast, "first");
    expect(await savePlan(forecast, "second")).toBeNull();
    const update = { ...forecast, revision: 1, machines: 10 };
    await savePlan(update, "second");
    expect(await savePlan(update, "first")).toBeNull();
    expect(await loadPlans()).toEqual([{ ...update, revision: 2 }]);
    expect(await loadRevenue()).toEqual([]);
    const month = newMonth("2026-11", "INR");
    month.sites[0].name = "Station";
    expect(await saveRevenue(month, "operator")).toMatchObject({ revision: 1 });
    expect(await saveRevenue(month, "other")).toBeNull();
    expect(await saveRevenue({ ...month, revision: 1, warehouse: 2000 }, "other")).toMatchObject({ revision: 2 });
    expect(await saveRevenue({ ...month, revision: 1 }, "operator")).toBeNull();
    const australian = newMonth(month.month, "AUD");
    australian.sites[0].name = "Station";
    expect(await saveRevenue(australian, "operator")).toMatchObject({ revision: 1 });
    expect(await loadRevenue()).toHaveLength(2);
    const response = { id: draft.id, form: "vending-customers" as const, site: "Gym", notes: "",
      products: ["Water" as const], choice: "Water" as const, frequency: "Daily", price: "3 AUD" };
    expect(await recordSurvey(response, "staff")).toBe(true);
    expect(await recordSurvey(response, "staff")).toBe(false);
    expect(await recentSurveys("vending-business")).toEqual([]);
    expect(await recentSurveys("vending-customers")).toMatchObject([{ site: "Gym", answers: { choice: "Water" } }]);
    const first = await saveChecklist(draft, "staff");
    expect(first).toEqual({ ...draft, revision: 1 });
    expect(await saveChecklist(draft, "staff")).toBeNull();
    expect(await saveChecklist({ ...draft, customer: "green gym", id: "777721d4-f255-44f9-a2df-53471b6db8ad" }, "staff")).toBeNull();
    const second = { ...draft, id: "333321d4-f255-44f9-a2df-53471b6db8ad", site: "Pool" };
    await saveChecklist(second, "staff");
    const items = { access: { owner: "Mai", eta: "2027-01-03", status: "Done" as const,
      notes: "Ref A42", signedBy: "Mai and Pat", signedOn: "2027-01-02" } };
    expect(await saveChecklist({ ...draft, revision: 1, items }, "staff")).toEqual({ ...draft, revision: 2, items });
    expect(await saveChecklist({ ...draft, revision: 1 }, "staff")).toBeNull();
    expect(await loadChecklists()).toEqual(expect.arrayContaining([
      { ...draft, revision: 2, items }, { ...second, revision: 1 },
    ]));
  } finally {
    await db.close();
  }
});

it("requires evidence for signed access and rejects unknown tasks and invalid dates", () => {
  const access = { owner: "Mai", eta: "2027-01-03", status: "Done", notes: "Ref A42", signedBy: "", signedOn: "" };
  const valid = { ...access, signedBy: "Mai and Pat", signedOn: "2027-01-02" };
  const accepts = (items: unknown) => checklistSchema.safeParse({ ...draft, items }).success;
  expect(accepts({ access })).toBe(false);
  expect(accepts({ access: valid })).toBe(true);
  expect(accepts({ access: { ...valid, eta: "2027-02-30" } })).toBe(false);
  expect(accepts({ bogus: valid })).toBe(false);
  expect(new Set(tasks.map(task => task.id)).size).toBe(tasks.length);
});

it("rejects unrecognised products and multiple first choices", async () => {
  const { surveySchema } = await import("../vending-surveys");
  const record = { id: draft.id, form: "vending-customers", site: "Gym", notes: "",
    products: ["Water"], choice: "Water", frequency: "Daily", price: "3 AUD" };
  expect(surveySchema.safeParse(record).success).toBe(true);
  expect(surveySchema.safeParse({ ...record, products: ["unknown"] }).success).toBe(false);
  expect(surveySchema.safeParse({ ...record, choice: ["Water", "Juice"] }).success).toBe(false);
  expect(surveySchema.safeParse({ ...record, choice: "Juice" }).success).toBe(false);
});

it("adds supply and access checks to existing sites without requiring new fields on old entries", () => {
  const original = { owner: "Mai", status: "Done", eta: "", signedBy: "Pat and Mai", signedOn: "2026-12-20", notes: "A42" };
  const saved = { ...draft, revision: 3, items: { access: original } };
  expect(checklistSchema.parse(saved)).toEqual(saved);
  for (const key of ["distributor", "warehouse", "storageAccess", "machineOrder", "stockOrder", "preorders", "siteAccess", "exit"]) {
    const items = { ...saved.items, [key]: { ...original, status: "In progress" } };
    expect(checklistSchema.parse({ ...saved, items }).items).toEqual(items);
  }
});
