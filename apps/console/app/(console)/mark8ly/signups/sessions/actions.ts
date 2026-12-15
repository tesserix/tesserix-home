"use server";

import { revalidatePath } from "next/cache";
import { createOrganisation, DuplicateContactError } from "@/lib/db/crm-writes";
import { SuppressedContactError } from "@/lib/db/crm-repo";
import {
  CONTACT_SOURCE,
  LAWFUL_BASIS_REQUIRED_MESSAGE,
  isSelectableLawfulBasis,
  unknownLawfulBasisMessage,
} from "@/lib/crm-provenance";
import { withCrmWrite } from "@/lib/crm-write";

export type FollowUpResult =
  | { ok: true; organisationId: string }
  | { ok: false; message: string };

// Deliberately loose: the CRM's unique index, not a regex, is the real check.
const PLAUSIBLE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Both refusals a hand-typed contact can produce — same allowlist as
 *  `organisations/new/actions.ts`. */
function mapContactRefusal(cause: unknown): { ok: false; message: string } | undefined {
  if (cause instanceof SuppressedContactError || cause instanceof DuplicateContactError) {
    return { ok: false, message: cause.message };
  }
  return undefined;
}

/**
 * Turns an abandoned mark8ly signup into a CRM lead. The lawful basis is
 * required and never defaulted; invalid input is not an audited event, so it
 * is refused before `withCrmWrite`.
 */
export async function followUpSignupAction(input: {
  sessionId: string;
  email: string;
  name: string;
  lawfulBasis: string;
}): Promise<FollowUpResult> {
  const name = input.name.trim();
  const email = input.email.trim();
  if (!name || name.length > 200) {
    return { ok: false, message: "Enter an organisation name of up to 200 characters." };
  }
  if (!PLAUSIBLE_EMAIL.test(email)) {
    return { ok: false, message: "That does not look like an email address." };
  }
  if (!input.lawfulBasis) return { ok: false, message: LAWFUL_BASIS_REQUIRED_MESSAGE };
  const lawfulBasis = input.lawfulBasis;
  if (!isSelectableLawfulBasis(lawfulBasis)) {
    return { ok: false, message: unknownLawfulBasisMessage(lawfulBasis) };
  }

  const result = await withCrmWrite(
    name,
    { capability: "crm" },
    () =>
      createOrganisation({
        name,
        contact: { email, lawfulBasis, source: CONTACT_SOURCE.manual },
        opportunity: { product: "mark8ly" },
      }),
    (outcome) => ({
      action: "crm.organisation.create",
      summary: { organisations: 1 },
      target: `${name} (${outcome.organisationId})`,
    }),
    mapContactRefusal,
  );
  if (!result.ok) return result;
  revalidatePath("/platform/crm");
  return { ok: true, organisationId: result.value.organisationId };
}
