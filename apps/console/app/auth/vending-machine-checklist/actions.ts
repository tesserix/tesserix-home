"use server";

import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { saveChecklist, recordSurvey, saveRevenue, savePlan } from "@/lib/db/vending";
import { checklistSchema, type Checklist } from "@/lib/vending";
import { surveySchema } from "@/lib/vending-surveys";
import { planSchema } from "@/lib/vending-plans";
import { revenueSchema } from "@/lib/vending-revenue";
import { forgetOperator, rememberName } from "@/lib/vending-session";
import { cookieOptions, vendingPath, vendingUser } from "@/lib/vending-auth";

export async function signOut() {
  const jar = await cookies();
  await forgetOperator(jar.get(rememberName)?.value, name => {
    jar.set(name, "", { ...cookieOptions, maxAge: 0 });
  });
  revalidatePath(vendingPath);
}

export async function saveAction(input: Checklist) {
  const actor = await vendingUser();
  if (!actor) return { ok: false as const, message: "Session expired. Sign in again in another tab, then retry." };
  const parsed = checklistSchema.safeParse(input);
  if (!parsed.success) return { ok: false as const, message: parsed.error.issues[0].message };
  try {
    const saved = await saveChecklist(parsed.data, actor);
    if (!saved) return { ok: false as const, message: input.revision
      ? "Someone changed this checklist. Copy your edits, then reload to see the latest version."
      : "This customer and site already exist. Open the saved checklist or use another location." };
    revalidatePath(vendingPath);
    return { ok: true as const, value: saved };
  } catch {
    return { ok: false as const, message: "Could not save. Check the site name is unique and retry." };
  }
}

export async function submitSurvey(input: unknown) {
  const actor = await vendingUser();
  if (!actor) return { ok: false, message: "Please sign in again before saving." };
  const parsed = surveySchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0].message };
  try {
    if (!await recordSurvey(parsed.data, actor)) return { ok: false, message: "This response was already recorded. Reload before adding another." };
    revalidatePath(vendingPath);
    return { ok: true, message: "Response recorded." };
  } catch {
    return { ok: false, message: "Could not save the response. Please retry." };
  }
}

export async function saveRevenueAction(input: unknown) {
  const actor = await vendingUser();
  if (!actor) return { ok: false as const, message: "Session expired. Sign in again in another tab, then retry." };
  const parsed = revenueSchema.safeParse(input);
  if (!parsed.success) return { ok: false as const, message: parsed.error.issues[0].message };
  try {
    const value = await saveRevenue(parsed.data, actor);
    if (!value) return { ok: false as const, message: "Another operator saved this month. Copy your changes and reload before editing." };
    revalidatePath(vendingPath);
    return { ok: true as const, value };
  } catch {
    return { ok: false as const, message: "Could not save this month. Your edits are still here. Retry." };
  }
}

export async function savePlanAction(input: unknown) {
  const actor = await vendingUser();
  if (!actor) return { ok: false as const, message: "Session expired. Sign in again in another tab, then retry." };
  const parsed = planSchema.safeParse(input);
  if (!parsed.success) return { ok: false as const, message: parsed.error.issues[0].message };
  try {
    const value = await savePlan(parsed.data, actor);
    if (!value) return { ok: false as const, message: "Another operator saved this plan. Copy your changes and reload before editing." };
    revalidatePath(vendingPath);
    return { ok: true as const, value };
  } catch {
    return { ok: false as const, message: "Could not save this plan. Your edits are still here. Retry." };
  }
}
