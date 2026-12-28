import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it, vi } from "vitest";
import { loadChecklists, reserveCode, saveChecklist, recordSurvey, recentSurveys } from "./vending";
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
    expect(await reserveCode(0)).toBe(true);
    expect(await reserveCode(0)).toBe(false);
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
