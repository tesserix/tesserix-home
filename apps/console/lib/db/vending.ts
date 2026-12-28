import { planSchema, type SavedPlan } from "../vending-plans";
import "server-only";
import { revenueSchema, type Month } from "../vending-revenue";
import { tesserixQuery } from "./tesserix";
import { checklistSchema, type Checklist } from "../vending";

const columns = "id, customer, site, items, revision";

export async function loadChecklists() {
  const rows = await tesserixQuery<Checklist>(
    `SELECT ${columns} FROM vending_checklists ORDER BY updated_at DESC, id`,
  );
  return rows.map(row => checklistSchema.parse(row));
}

export async function saveChecklist(input: Checklist, actor: string) {
  const { id, customer, site, items, revision } = checklistSchema.parse(input);
  const values = [id, customer, site, JSON.stringify(items), actor];
  const rows = revision === 0
    ? await tesserixQuery<Checklist>(
        `INSERT INTO vending_checklists (id, customer, site, items, updated_by)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING ${columns}`, values)
    : await tesserixQuery<Checklist>(
        `UPDATE vending_checklists SET customer = $2, site = $3, items = $4, updated_by = $5,
         revision = revision + 1, updated_at = now()
         WHERE id = $1 AND revision = $6 RETURNING ${columns}`, [...values, revision]);
  return rows[0] ?? null;
}


export async function recordSurvey(survey: import("../vending-surveys").Survey, actor: string) {
  const { id, form, site, ...answers } = survey;
  const rows = await tesserixQuery(
    `INSERT INTO vending_surveys (id, survey, site, answers, recorded_by)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING id`,
    [id, form, site, JSON.stringify(answers), actor]);
  return rows.length === 1;
}

export function recentSurveys(form: string) {
  return tesserixQuery<{ site: string; answers: Record<string, string | string[]> }>(
    `SELECT site, answers FROM vending_surveys WHERE survey = $1 ORDER BY recorded_at DESC LIMIT 25`, [form]);
}

export async function loadRevenue() {
  const rows = await tesserixQuery<{ month: string; currency: string; revision: number; figures: object }>(
    "SELECT currency, month, revision, figures FROM vending_revenue ORDER BY month DESC, currency",
  );
  return rows.map(({ currency, month, revision, ...row }) =>
    revenueSchema.parse({ ...row.figures, currency, month, revision }));
}

export async function saveRevenue(input: Month, actor: string) {
  const { currency, month, revision, ...figures } = revenueSchema.parse(input);
  const values = [currency, month, JSON.stringify(figures), actor];
  const [saved] = revision === 0
    ? await tesserixQuery<{ revision: number }>(
      "INSERT INTO vending_revenue (currency, month, figures, updated_by) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING revision", values)
    : await tesserixQuery<{ revision: number }>(
      "UPDATE vending_revenue SET figures = $3, updated_by = $4, updated_at = now(), revision = revision + 1 WHERE currency = $1 AND month = $2 AND revision = $5 RETURNING revision",
      [...values, revision]);
  return saved ? { ...figures, currency, month, revision: saved.revision } : null;
}

export async function loadPlans() {
  const rows = await tesserixQuery<{ month: string; currency: string; revision: number; settings: object }>(
    "SELECT currency, month, revision, settings FROM vending_profit_plans ORDER BY month DESC, currency",
  );
  return rows.map(({ currency, month, revision, ...row }) =>
    planSchema.parse({ ...row.settings, currency, month, revision }));
}

export async function savePlan(input: SavedPlan, actor: string) {
  const { currency, month, revision, ...settings } = planSchema.parse(input);
  const values = [currency, month, JSON.stringify(settings), actor];
  const [saved] = revision === 0
    ? await tesserixQuery<{ revision: number }>(
      "INSERT INTO vending_profit_plans (currency, month, settings, updated_by) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING revision", values)
    : await tesserixQuery<{ revision: number }>(
      "UPDATE vending_profit_plans SET settings = $3, updated_by = $4, updated_at = now(), revision = revision + 1 WHERE currency = $1 AND month = $2 AND revision = $5 RETURNING revision",
      [...values, revision]);
  return saved ? { ...settings, currency, month, revision: saved.revision } : null;
}
