import "server-only";

import { withDeadline } from "@/lib/auth/deadline";
import { defaultOwner } from "@/lib/crm-keys/owner";
import { tesserixQuery } from "@/lib/db/tesserix";
import type { QueueEnvironment } from "./onboarding-requests";

export interface Assignee {
  email: string;
  name?: string;
}

// The caller gates the current responder. Other candidates need both an
// unexpired console session and a still-enabled staff account.
export async function onboardingAssignees(
  me: Assignee & { sub: string },
  environment: QueueEnvironment,
): Promise<Assignee[]> {
  const self = { email: me.email, name: me.name };
  const others = await withDeadline(signedInStaff(me.sub, environment), 3000, "Staff lookup timed out")
    .catch(() => []);
  const byEmail = new Map<string, Assignee>();
  for (const person of [self, ...others]) {
    const key = person.email.toLowerCase();
    if (!byEmail.has(key)) byEmail.set(key, person);
  }
  return [...byEmail.values()];
}

async function signedInStaff(sub: string, environment: QueueEnvironment): Promise<Assignee[]> {
  const rows = await tesserixQuery<{ sub: string }>(
    `SELECT DISTINCT sub FROM operator_api_tokens
     WHERE session_expires_at > now() AND sub <> $1
       AND 'respond' = ANY(capabilities)
       AND ($2 = 'production' OR 'platform' = ANY(capabilities))
     ORDER BY sub`,
    [sub, environment],
  );
  const lookup = defaultOwner();
  const people: Assignee[] = [];
  for (let i = 0; i < rows.length; i += 5) {
    const batch = await Promise.all(rows.slice(i, i + 5).map((row) => lookup(row.sub)));
    for (const person of batch) {
      if (!person?.email || person.email.length > 200 || !person.capabilities.includes("respond")) continue;
      if (environment === "development" && !person.capabilities.includes("platform")) continue;
      people.push({ email: person.email, name: person.name });
    }
  }
  return people.sort((a, b) => (a.name || a.email).localeCompare(b.name || b.email));
}
