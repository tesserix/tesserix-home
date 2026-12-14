import "server-only";

import { z } from "zod";
import type { KeyPrincipal } from "../crm-keys/keys";
import { REVIEW_STATES } from "../crm";
import { CONTACT_SOURCE, type LawfulBasis } from "../crm-provenance";
import { auditedOperation, type AuditDescription } from "../db/audit-repo";
import { listOrganisations } from "../db/crm-browse-repo";
import { normalizeInstagramHandle } from "../db/crm-identity";
import { findMatchingOrganisationId, isErased } from "../db/crm-import-repo";
import { organisationDetail } from "../db/crm-organisation-repo";
import { reviewOrganisation, ReviewReasonRequiredError, ReviewStateChangedError } from "../db/crm-review";
import { primaryContactOrder } from "../db/crm-sql";
import { isSuppressed } from "../db/crm-suppressions-repo";
import { isSafeWebsiteUrl } from "../db/crm-url";
import { logActivity, SuppressedContactError } from "../db/crm-write-repo";
import {
  createOrganisation,
  DuplicateContactError,
  setFollowersCount,
  setLawfulBasis,
  updateOrganisation,
} from "../db/crm-writes";
import { tesserixQuery } from "../db/tesserix";

/**
 * The CRM connector's tools (docs/superpowers/plans/2026-12-14-crm-connector.md).
 * Each is a plain function of (principal, input) over the console's own CRM
 * writers, so the connector adds no second write path. Every write is audited
 * as `crm.connector.<tool>` under the principal and recorded in the CRM as
 * `principal.actor`. A refusal is `{ ok: false, error }` written for an agent
 * to read and act on; nothing here throws for a bad request.
 */

export type ToolName =
  | "search_leads"
  | "get_lead"
  | "check_duplicate"
  | "add_lead"
  | "update_lead"
  | "log_activity"
  | "review_lead";

export type ToolResult = { ok: true; data: unknown } | { ok: false; error: string };

/** Tools that write: each one counts against the key's rate limit. */
export const WRITE_TOOLS: ReadonlySet<ToolName> = new Set(["add_lead", "update_lead", "log_activity", "review_lead"]);

const READS: ToolName[] = ["search_leads", "get_lead", "check_duplicate"];

/** Which tools a key gets. A tool not listed is not registered for it at all. */
export function toolsFor(principal: KeyPrincipal): ToolName[] {
  if (principal.kind === "personal") return [...READS, "add_lead", "update_lead", "log_activity", "review_lead"];
  if (principal.agent === "muse") return [...READS, "add_lead", "update_lead"];
  return [...READS, "update_lead", "review_lead"];
}

const LAWFUL_BASES = ["legitimate_interests", "dpdp_public_data_exempt", "consent", "contract", "not_assessed"] as const;
/** Consent and contract need evidence an agent cannot hold. */
const AGENT_LAWFUL_BASES: ReadonlySet<string> = new Set(["legitimate_interests", "dpdp_public_data_exempt", "not_assessed"]);

export const TOOL_INPUTS = {
  search_leads: z.object({
    query: z.string().max(200).optional().describe("Text to match in a lead's name, contact name, email or Instagram handle."),
    review: z.enum(REVIEW_STATES).optional().describe("Which list: approved (default, the team's), pending or rejected."),
    limit: z.number().int().min(1).max(50).optional().describe("At most this many leads (default 20)."),
  }),
  get_lead: z.object({ organisationId: z.string().uuid() }),
  check_duplicate: z.object({
    instagramHandle: z.string().max(100).optional(),
    email: z.string().max(320).optional(),
    name: z.string().max(200).optional(),
  }),
  add_lead: z.object({
    name: z.string().min(1).max(200).describe("The shop's name."),
    instagramHandle: z.string().max(100).describe("Required. With or without @."),
    contactName: z.string().max(200).optional(),
    email: z.string().max(320).optional(),
    bio: z.string().max(2000).optional(),
    followers: z.number().int().min(0).optional(),
    posts: z.number().int().min(0).optional(),
    bioLink: z.string().max(500).optional().describe("The link in the bio, if any (http/https)."),
    location: z.string().max(200).optional(),
    country: z.string().length(2).optional().describe("ISO 3166-1 alpha-2, only if the profile shows it."),
    category: z.array(z.string().max(60)).max(10).optional().describe("What they sell, e.g. crochet, candles."),
    latestPostAt: z.string().max(40).optional().describe("Date of the latest post."),
    foundVia: z.string().max(300).optional().describe("Where or how the lead was found."),
    countryEvidence: z.string().max(500).optional().describe("What on the profile shows the country."),
    profileUrl: z.string().max(500).optional(),
  }),
  update_lead: z.object({
    organisationId: z.string().uuid(),
    location: z.string().max(200).optional(),
    websiteUrl: z.string().max(500).optional(),
    category: z.array(z.string().max(60)).max(10).optional(),
    followers: z.number().int().min(0).optional(),
    lawfulBasis: z.enum(LAWFUL_BASES).optional(),
  }),
  log_activity: z.object({
    organisationId: z.string().uuid(),
    kind: z.enum(["note", "dm_sent", "dm_received"]),
    body: z.string().min(1).max(4000),
    opportunityId: z.string().uuid().optional(),
  }),
  review_lead: z.object({
    organisationId: z.string().uuid(),
    decision: z.enum(["approved", "rejected"]),
    reason: z.string().max(1000).optional().describe("Required to reject."),
  }),
} satisfies Record<ToolName, z.ZodObject>;

export const TOOL_DESCRIPTIONS: Record<ToolName, string> = {
  search_leads: "Search the CRM's leads. Defaults to the team's approved list; pass review=pending for leads awaiting review.",
  get_lead: "One lead: its details, contacts, deals and recent activity.",
  check_duplicate: "Whether a handle, email or shop name is already in the CRM (in any review state), on the do-not-contact list, or erased.",
  add_lead: "Add an Instagram seller as a lead. Check for duplicates first. Include the evidence you used.",
  update_lead: "Correct a lead's location, website, category, follower count or lawful basis. Only the fields you send change.",
  log_activity: "Record a DM sent, a DM received, or a note on a lead.",
  review_lead: "Approve a lead into the team's queues, or reject it with a reason.",
};

type Input<T extends ToolName> = z.infer<(typeof TOOL_INPUTS)[T]>;

const allowed = (principal: KeyPrincipal, tool: ToolName) => toolsFor(principal).includes(tool);
const refuse = (error: string): ToolResult => ({ ok: false, error });
const NOT_ALLOWED = "This key cannot use that tool.";

function auditActor(principal: KeyPrincipal): string {
  return principal.kind === "personal" ? principal.ownerSub : principal.actor;
}

async function audited<T>(
  principal: KeyPrincipal,
  tool: ToolName,
  target: string,
  operation: () => Promise<T>,
  summary: (result: T) => AuditDescription["summary"] = () => ({ changes: 1 }),
): Promise<T> {
  return auditedOperation({
    actor: auditActor(principal),
    target,
    operation,
    describe: (result) => ({ action: `crm.connector.${tool}`, summary: summary(result) }),
  });
}

async function reviewFacts(organisationId: string) {
  const rows = await tesserixQuery<{ review_state: string; added_by: string | null }>(
    `SELECT review_state, added_by FROM crm_organisations WHERE id = $1`,
    [organisationId],
  );
  return rows[0] ?? null;
}

async function primaryContactId(organisationId: string): Promise<string | null> {
  const rows = await tesserixQuery<{ id: string }>(
    `SELECT id FROM crm_contacts WHERE organisation_id = $1 AND erased_at IS NULL ORDER BY ${primaryContactOrder("")} LIMIT 1`,
    [organisationId],
  );
  return rows[0]?.id ?? null;
}

function describeError(cause: unknown): string | null {
  if (cause instanceof SuppressedContactError) return "This lead is on the do-not-contact list.";
  if (cause instanceof DuplicateContactError) return cause.message;
  if (cause instanceof ReviewReasonRequiredError) return cause.message;
  if (cause instanceof ReviewStateChangedError) return cause.message;
  return null;
}

async function guarded(run: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await run();
  } catch (cause) {
    const known = describeError(cause);
    if (known) return refuse(known);
    console.error("[crm-connector] tool failed", { cause: cause instanceof Error ? cause.message : String(cause) });
    return refuse("The CRM could not complete that. Try again shortly.");
  }
}

// ── Reads ────────────────────────────────────────────────────────────────

export async function searchLeads(_principal: KeyPrincipal, input: Input<"search_leads">): Promise<ToolResult> {
  return guarded(async () => {
    const page = await listOrganisations({ search: input.query?.trim() || undefined, review: input.review }, input.limit ?? 20);
    return {
      ok: true,
      data: page.rows.map((r) => ({
        id: r.id,
        name: r.name,
        instagramHandle: r.contactHandle,
        location: r.location,
        country: r.country,
        followers: r.followersCount,
        openDeals: r.openOpportunities,
        addedAt: r.createdAt,
      })),
    };
  });
}

export async function getLead(_principal: KeyPrincipal, input: Input<"get_lead">): Promise<ToolResult> {
  return guarded(async () => {
    const detail = await organisationDetail(input.organisationId);
    if (!detail) return refuse("No lead with that id.");
    const o = detail.organisation;
    // What the audit judges on, which the console's detail read does not carry.
    const profiles = await tesserixQuery<{ id: string; biography: string | null; posts_count: number | null; source: string | null }>(
      `SELECT id, biography, posts_count, source FROM crm_contacts WHERE organisation_id = $1`,
      [input.organisationId],
    );
    const profile = new Map(profiles.map((p) => [p.id, p]));
    const evidence = (
      await tesserixQuery<{ evidence: Record<string, unknown> | null }>(
        `SELECT metadata -> 'evidence' AS evidence FROM crm_activities
          WHERE organisation_id = $1 AND kind = 'note' AND metadata ? 'evidence'
          ORDER BY occurred_at DESC LIMIT 1`,
        [input.organisationId],
      )
    )[0]?.evidence ?? null;
    return {
      ok: true,
      data: {
        id: o.id,
        name: o.name,
        location: o.location,
        country: o.country,
        websiteUrl: o.websiteUrl,
        category: o.category,
        reviewState: o.reviewState,
        reviewReason: o.reviewReason,
        contacts: detail.contacts.map((c) => ({
          id: c.id,
          name: c.name,
          email: c.email,
          instagramHandle: c.instagramHandle,
          followers: c.followersCount,
          posts: profile.get(c.id)?.posts_count ?? null,
          bio: profile.get(c.id)?.biography ?? null,
          source: profile.get(c.id)?.source ?? null,
          isPrimary: c.isPrimary,
        })),
        evidence,
        deals: detail.opportunities
          .filter((d) => !d.voidedAt)
          .map((d) => ({ id: d.id, product: d.product, stage: d.stage, nextActionAt: d.nextActionAt, lastContactedAt: d.lastContactedAt })),
        recentActivity: detail.activities.slice(0, 20).map((a) => ({ kind: a.kind, actor: a.actor, body: a.body, at: a.occurredAt })),
      },
    };
  });
}

export async function checkDuplicate(_principal: KeyPrincipal, input: Input<"check_duplicate">): Promise<ToolResult> {
  return guarded(async () => {
    const instagramHandle = input.instagramHandle?.trim() ? normalizeInstagramHandle(input.instagramHandle) : undefined;
    const email = input.email?.trim() || undefined;
    let organisationId = instagramHandle || email ? await findMatchingOrganisationId({ instagramHandle, email }) : null;
    if (!organisationId && input.name?.trim()) {
      const rows = await tesserixQuery<{ id: string }>(
        `SELECT id FROM crm_organisations WHERE lower(name) = lower($1) LIMIT 1`,
        [input.name.trim()],
      );
      organisationId = rows[0]?.id ?? null;
    }
    const facts = organisationId ? await reviewFacts(organisationId) : null;
    const suppressed = instagramHandle || email ? await isSuppressed({ instagramHandle, email }) : false;
    const erased = instagramHandle || email ? await isErased({ instagramHandle, email }) : false;
    return {
      ok: true,
      data: {
        duplicate: Boolean(organisationId) || erased,
        organisationId,
        reviewState: facts?.review_state ?? null,
        doNotContact: suppressed,
        erased,
      },
    };
  });
}

// ── Writes ───────────────────────────────────────────────────────────────

export async function addLead(principal: KeyPrincipal, input: Input<"add_lead">): Promise<ToolResult> {
  if (!allowed(principal, "add_lead")) return refuse(NOT_ALLOWED);
  const instagramHandle = normalizeInstagramHandle(input.instagramHandle ?? "");
  if (!instagramHandle) return refuse("An Instagram handle is required.");
  const email = input.email?.trim() || undefined;

  return guarded(async () => {
    const existing = await findMatchingOrganisationId({ instagramHandle, email });
    if (existing) return refuse(`Already in the CRM as lead ${existing}. Use get_lead or update_lead instead.`);
    if (await isErased({ instagramHandle, email })) return refuse("This person asked to be erased from the CRM.");
    if (await isSuppressed({ instagramHandle, email })) return refuse("This lead is on the do-not-contact list.");

    const country = input.country?.toUpperCase();
    // Decided by market, and only when the profile shows one: India has no
    // legitimate-interests basis (DPDP), so an unknown country stays
    // not_assessed (research-only) until someone sets it.
    const lawfulBasis: LawfulBasis = !country
      ? "not_assessed"
      : country === "IN"
        ? "dpdp_public_data_exempt"
        : "legitimate_interests";
    const bioLink = input.bioLink?.trim();
    const isMuse = principal.kind === "agent";

    const { organisationId } = await audited(principal, "add_lead", input.name, async () => {
      const created = await createOrganisation({
        name: input.name.trim(),
        location: input.location,
        websiteUrl: bioLink && isSafeWebsiteUrl(bioLink) ? bioLink : undefined,
        category: input.category,
        reviewState: isMuse ? "pending" : "approved",
        addedBy: principal.actor,
        contact: {
          name: input.contactName,
          email,
          instagramHandle,
          lawfulBasis,
          source: isMuse ? CONTACT_SOURCE.muse : CONTACT_SOURCE.claude,
          biography: input.bio,
          followersCount: input.followers,
          postsCount: input.posts,
        },
        opportunity: { product: "mark8ly" },
      });
      await tesserixQuery(
        `INSERT INTO crm_activities (organisation_id, kind, actor, body, metadata)
         VALUES ($1, 'note', $2, $3, $4::jsonb)`,
        [
          created.organisationId,
          principal.actor,
          isMuse ? "Found on Instagram; awaiting review" : "Added via Claude",
          JSON.stringify({
            evidence: {
              profileUrl: input.profileUrl ?? null,
              bioLink: bioLink ?? null,
              latestPostAt: input.latestPostAt ?? null,
              foundVia: input.foundVia ?? null,
              country: country ?? null,
              countryEvidence: input.countryEvidence ?? null,
              followers: input.followers ?? null,
              posts: input.posts ?? null,
            },
          }),
        ],
      );
      return created;
    });
    return { ok: true, data: { organisationId, reviewState: isMuse ? "pending" : "approved" } };
  });
}

export async function updateLead(principal: KeyPrincipal, input: Input<"update_lead">): Promise<ToolResult> {
  if (!allowed(principal, "update_lead")) return refuse(NOT_ALLOWED);
  return guarded(async () => {
    const facts = await reviewFacts(input.organisationId);
    if (!facts) return refuse("No lead with that id.");
    if (principal.kind === "agent") {
      if (facts.review_state !== "pending") return refuse("Only leads awaiting review can be changed with this key.");
      if (principal.agent === "muse" && facts.added_by !== principal.actor) {
        return refuse("Muse can change only the leads it added.");
      }
    }
    if (principal.kind === "agent" && input.lawfulBasis && !AGENT_LAWFUL_BASES.has(input.lawfulBasis)) {
      return refuse("An agent can set only legitimate_interests, dpdp_public_data_exempt or not_assessed.");
    }
    const websiteUrl = input.websiteUrl?.trim();
    if (websiteUrl && !isSafeWebsiteUrl(websiteUrl)) return refuse("The website must be an http(s) address.");

    await audited(principal, "update_lead", input.organisationId, async () => {
      if (input.location !== undefined || websiteUrl !== undefined || input.category !== undefined) {
        // updateOrganisation replaces every editable field, so merge first:
        // a field the caller did not send keeps its value.
        const current = (
          await tesserixQuery<{ name: string; location: string | null; website_url: string | null; category: string[]; tags: string[] }>(
            `SELECT name, location, website_url, category, tags FROM crm_organisations WHERE id = $1`,
            [input.organisationId],
          )
        )[0];
        await updateOrganisation({
          organisationId: input.organisationId,
          actor: principal.actor,
          name: current.name,
          location: input.location ?? current.location ?? undefined,
          websiteUrl: websiteUrl ?? current.website_url ?? undefined,
          category: input.category ?? current.category,
          tags: current.tags,
        });
      }
      if (input.followers !== undefined || input.lawfulBasis !== undefined) {
        const contactId = await primaryContactId(input.organisationId);
        if (!contactId) throw new Error("no contact");
        if (input.followers !== undefined) {
          await setFollowersCount({ contactId, followersCount: input.followers, actor: principal.actor });
        }
        if (input.lawfulBasis !== undefined) {
          await setLawfulBasis({ contactId, lawfulBasis: input.lawfulBasis, actor: principal.actor });
        }
      }
    });
    return { ok: true, data: { organisationId: input.organisationId } };
  });
}

export async function logLeadActivity(principal: KeyPrincipal, input: Input<"log_activity">): Promise<ToolResult> {
  if (!allowed(principal, "log_activity")) return refuse(NOT_ALLOWED);
  return guarded(async () => {
    if (!(await reviewFacts(input.organisationId))) return refuse("No lead with that id.");
    if (input.opportunityId) {
      const owns = await tesserixQuery(`SELECT 1 FROM crm_opportunities WHERE id = $1 AND organisation_id = $2`, [
        input.opportunityId,
        input.organisationId,
      ]);
      if (owns.length === 0) return refuse("That deal does not belong to this lead.");
    }
    await audited(principal, "log_activity", input.organisationId, () =>
      logActivity({
        organisationId: input.organisationId,
        opportunityId: input.opportunityId,
        kind: input.kind,
        actor: principal.actor,
        body: input.body,
      }),
    );
    return { ok: true, data: { logged: input.kind } };
  });
}

export async function reviewLead(principal: KeyPrincipal, input: Input<"review_lead">): Promise<ToolResult> {
  if (!allowed(principal, "review_lead")) return refuse(NOT_ALLOWED);
  if (input.decision === "rejected" && !input.reason?.trim()) return refuse("A reason is required to reject a lead.");
  return guarded(async () => {
    if (!(await reviewFacts(input.organisationId))) return refuse("No lead with that id.");
    const outcome = await audited(
      principal,
      "review_lead",
      input.organisationId,
      () =>
        reviewOrganisation({
          organisationId: input.organisationId,
          decision: input.decision,
          reason: input.reason,
          actor: principal.actor,
          onlyFrom: principal.kind === "agent" ? "pending" : undefined,
        }),
      (r) => ({ approved: r.to === "approved" ? 1 : 0, rejected: r.to === "rejected" ? 1 : 0 }),
    );
    return { ok: true, data: outcome };
  });
}

/** Run a tool by name with already-validated input. */
export async function runTool(principal: KeyPrincipal, tool: ToolName, input: unknown): Promise<ToolResult> {
  switch (tool) {
    case "search_leads":
      return searchLeads(principal, input as Input<"search_leads">);
    case "get_lead":
      return getLead(principal, input as Input<"get_lead">);
    case "check_duplicate":
      return checkDuplicate(principal, input as Input<"check_duplicate">);
    case "add_lead":
      return addLead(principal, input as Input<"add_lead">);
    case "update_lead":
      return updateLead(principal, input as Input<"update_lead">);
    case "log_activity":
      return logLeadActivity(principal, input as Input<"log_activity">);
    case "review_lead":
      return reviewLead(principal, input as Input<"review_lead">);
  }
}
