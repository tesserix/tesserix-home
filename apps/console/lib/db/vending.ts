import "server-only";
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

export async function reserveCode(operatorId: number) {
  const rows = await tesserixQuery(
    `INSERT INTO vending_code_requests (operator_id, requested_at) VALUES ($1, now())
     ON CONFLICT (operator_id) DO UPDATE SET requested_at = now()
     WHERE vending_code_requests.requested_at < now() - interval '1 minute'
     RETURNING operator_id`, [operatorId]);
  return rows.length === 1;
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
