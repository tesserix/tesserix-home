// Not in actions.ts: a "use server" file may only export async functions.
const FREE_MAIL = new Set([
  "gmail.com",
  "yahoo.com",
  "outlook.com",
  "hotmail.com",
  "icloud.com",
  "proton.me",
  "rediffmail.com",
]);

/** Prefill for the lead's organisation: the domain for a business address, the
 *  whole address for free-mail (a shared domain names no organisation). */
export function organisationNameFromEmail(email: string): string {
  const domain = email.split("@")[1]?.trim().toLowerCase();
  if (!domain || FREE_MAIL.has(domain)) return email;
  return domain;
}
