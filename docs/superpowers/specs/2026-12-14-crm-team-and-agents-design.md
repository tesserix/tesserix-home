# Console sign-in, CRM team access and CRM agents — design

Date: 2026-12-14. Decided with Mahesh in chat; calls marked **(my call)** were
delegated and can be overruled in review.

## Why

1. Signing in to the console is a chore: the Cognito refresh token lives 12 hours
   and MFA is required, so every browser asks for a password and an
   authenticator code every day.
2. The social media team will work the CRM (add and edit leads, log DMs) and
   needs console accounts that reach the CRM and nothing else.
3. Muse (Meta's AI agent, with Instagram access) will find leads and add them to
   the CRM. Claude will check what Muse adds every morning, and people will also
   ask Claude, in chat, to update leads for them.

## Goals

- Sign in about once a month per browser; passkeys (Touch ID / Face ID /
  Windows Hello) instead of password + code.
- A "CRM editor" role for the social media team.
- One CRM connector (MCP) that Muse, the scheduled Claude audit, and people's
  own Claude chats all use, with every change attributed to who made it.
- Muse's leads stay out of the team's queues until the morning audit approves
  them.

## Non-goals

- The full access model (teams × product × feature grants, #691). This adds one
  group, not the model.
- Claude or Muse sending DMs. People send DMs; the CRM only records them.
- Claude reading Instagram. The audit judges what Muse recorded.
- A general public API for the CRM.

## Anti-goals (would make this a failure even if it works)

- MFA switched off, or a sign-in path that skips the second factor.
- An agent able to delete, erase, import, or bulk-send.
- A change in the CRM that can't be traced to a person or a named agent.
- Muse's unreviewed leads appearing in the team's queues, funnel counts or
  search results as if they were real leads.
- A leaked agent key that can't be revoked on its own.

## Constraints

- Console runs on AWS (SST, `infra/aws`): Next.js on Lambda behind CloudFront at
  `console.tesserix.app`. Staff Cognito pool `ap-south-1_HNHkFDM1t`, ESSENTIALS
  tier, MFA `ON` (TOTP), invite-only, custom sign-in pages
  (`apps/console/lib/auth/cognito-signin.ts`), app client "Console": access/id
  token 15 minutes, refresh 12 hours, flows `USER_PASSWORD_AUTH` + refresh.
- Capabilities come from the pre-token trigger
  (`infra/aws/functions/pre-token.ts`): group `super-admin` → every operator
  capability. The console re-checks capabilities live
  (`checkOperatorCapabilityLive`).
- CRM writes happen in the console, through `withCrmWrite`
  (`apps/console/lib/crm-write.ts`) and `lib/db/crm-writes.ts`, with an audit row
  per write (`auditedOperation`). platform-api serves the CRM queues
  (`/v1/crm/queues/*`). Every CRM gate today is the single `crm` capability,
  except erasure/delete (`hard-delete`).
- Contact rules already in the CRM stay in force: lawful basis by market (India →
  `dpdp_public_data_exempt`, others → `legitimate_interests`), never infer
  country from source, the do-not-contact list, erased identifiers.
- Repo rules: no AI attribution in git artefacts; production DB writes and
  merges go through Mahesh; secrets never printed, stored in SSM.

## Decisions

### Part 1 — Sign-in

**1a. 30-day sessions.** Console app client refresh token → 30 days; the
console's own session cookie (`lib/auth/mint-session.ts`) matches. Access token
stays 15 minutes and the console re-checks capabilities every 5 minutes
(`CAPABILITY_REVALIDATE_SECONDS`), so a disabled or removed user loses access
within minutes; signing out revokes the refresh token at once. Applies to
everyone. *Builder verifies* the 5-minute re-check really reaches Cognito on
the Cognito path (its comments describe the Zitadel era and an allowlist
short-circuit); if it doesn't, fix that in the same change — a 30-day cookie
must not outlive a removed user.

**1b. Passkeys.** Everyone can add one or more passkeys on their profile page
and remove them; the sign-in page gets "Sign in with passkey". A passkey
sign-in (with user verification) counts as MFA, so MFA stays `ON`. Password +
authenticator code remains the fallback (new device, lost passkey). Cognito
pieces: `WebAuthnConfiguration` (relying party `console.tesserix.app`,
`FactorConfiguration: MULTI_FACTOR_WITH_USER_VERIFICATION`),
`AllowedFirstAuthFactors` adds `WEB_AUTHN`, client adds `ALLOW_USER_AUTH`;
registration via `StartWebAuthnRegistration`/`CompleteWebAuthnRegistration`,
sign-in via `InitiateAuth USER_AUTH` + `RespondToAuthChallenge`.

*First task of 1b:* confirm on the dev pool that Cognito allows passkey sign-in
while MFA is `ON` with that factor configuration. If it does not, stop and bring
it back to Mahesh — the fallback (MFA `OPTIONAL` with enforcement in the
console) changes the security story and is his call.

### Part 2 — CRM editor role

New Cognito group `crm-editor` → capabilities `read` + `crm`. Super-admin keeps
everything.

- **Can:** see the whole CRM (organisations, contacts, opportunities, queues,
  the review lists), add and edit leads, log activity (`dm_sent`,
  `dm_received`, notes …), move stages, use DM templates, view and edit the
  do-not-contact list, approve or reject leads in review **(my call)**.
- **Cannot:** CSV import, delete/erase (`hard-delete`), bulk send
  (`mass-send`), anything outside the CRM.
- New risk capability `crm-import` gates CSV import (today it is plain `crm`).
  Super-admin gets it; `crm-editor` does not.
- The sidebar already filters by capability; a CRM editor sees the CRM only.
- People are invited with the existing invite script, which Mahesh runs.

### Part 3 — CRM connector, agents and review

**One MCP server, in the console app** (`/api/mcp`, streamable HTTP,
stateless), because the CRM write path and its audit live in the console. It
calls the same write functions as the console UI — no second write path.

**Tools (my call on the exact set):** `search_leads`, `get_lead`,
`check_duplicate` (Instagram handle / email / name, including voided, rejected,
do-not-contact, erased, and converted Mark8ly customers), `add_lead`,
`update_lead`, `log_activity`, `review_lead` (approve/reject with reason). No
delete, erase, import, bulk-send or stage-to-won tools exist at all.

**Who connects and how:**

| Caller | Credential | Recorded as | Can |
|---|---|---|---|
| Muse | agent key "Muse" | `agent:muse` | search, check_duplicate, add_lead; update only its own leads while pending review |
| Morning audit | agent key "Claude audit" | `agent:claude-audit` | search, get, check_duplicate, update fields of pending leads, review_lead |
| A person's Claude chat | personal key, issued on that person's profile page | `<person> via Claude` | exactly that person's CRM capabilities, re-checked on every call |

- Keys are random, shown once, stored hashed, revocable one by one, with
  last-used time. Agent keys are issued and revoked by super-admin on a new
  console page; personal keys by the person themselves.
- A personal key belongs to a Cognito user (by `sub`). Each call re-checks the
  owner through the same live capability path the console uses; if the owner is
  disabled, lost `crm`, or Cognito can't be reached, the call is refused (fail
  closed).
- A person's `review_lead` (from the console or their Claude) may overrule the
  audit; the lead's history keeps both decisions and who made each.
- Rate limit per key **(my call: 60 writes/minute)**.
- Clients, all with a pasted key in an `Authorization: Bearer` header, no OAuth:
  Muse (custom connector with API key), Claude Code (`claude mcp add --transport
  http ... --header`), Claude desktop app (`claude_desktop_config.json` entry
  running `mcp-remote <url> --header Authorization:...`). claude.ai web custom
  connectors (OAuth-only) are out of scope.
- Agents are not Cognito users: a Cognito user needs a password and an
  authenticator code, which an agent can't do. An agent key is the CRM-only
  identity instead.

**Review holding area.** Every organisation gets a review state, `approved`
by default: existing rows, console adds, CSV imports, people's Claude chats and
platform-api writers all stay `approved`. Only a lead added through an agent key
starts `pending`. Pending and rejected leads are excluded from every queue, count,
funnel, search result and export the team works from (console and platform-api
queues alike). Two new CRM lists: "Awaiting review" and "Rejected", visible to
`crm` holders. Approving moves the lead into the normal queues; rejecting keeps
it with the reason; a person with `crm` can override either way. Leakage is the
risk here, so reads should go through one choke point (for example a view of
live organisations) rather than a filter added to each query, plus a test that
fails when a CRM read path ignores review state.

**What Muse must send with `add_lead`:** Instagram handle and profile URL, name,
bio, follower and post counts, date of the latest post, the bio's external
link, any location/price/phone-code evidence of country, product category, and
where Muse found it. The audit judges only on this; the tool rejects an add
missing the handle.

These map onto existing fields — no new columns besides review state: handle,
bio, follower/post counts on `crm_contacts`; bio link → `website_url`; category
→ `crm_organisations.category`; `source` = `muse`. Latest-post date, where it
was found, and the country evidence go in the metadata of the lead's first
activity (a `note`), which the audit reads.

### Part 4 — Morning audit

Runs daily at 08:00 IST **(my call)**: an EventBridge-scheduled Lambda in
`infra/aws` runs its own tool loop against the Claude API (latest Sonnet). Each
tool call goes to the connector's public HTTPS URL with the "Claude audit" key,
the same door Muse uses. The Anthropic API key lives in SSM in the platform
account. Expected cost is well under a dollar a day at tens of leads.
It then posts a summary to Slack
`#crm-audit` via an incoming webhook (URL and API key in SSM). **(my call:
our own Lambda rather than a Claude Code cloud routine, so it deploys, logs and
alerts with the rest of the stack.)**

**Approve** when all hold:
- Sells physical products on Instagram (handmade, crafts, clothing, jewellery,
  home goods, food), takes orders by DM/WhatsApp, and has no own online store
  (a Shopify or shop link in bio → reject).
- 500 to 50,000 followers.
- Posted in the last 30 days.
- Country is evidenced on the profile and is one of the CRM markets
  (`COUNTRY_LABELS` in `@tesserix/crm-country`).

**Reject with a reason** when: duplicate (any match from `check_duplicate`),
already a Mark8ly customer, not a seller (influencer, NGO, reseller,
dropshipper), dead or private account, or country not evidenced.

**On approve:** set country (the organisation's location, which
`@tesserix/crm-country` reads), product `mark8ly` on the opportunity, lawful
basis by market, and add a note naming the rules it passed. Follower band is
derived from `followers_count` (`FOLLOWER_BANDS`), not stored.

**Follow-up checks (report only, no changes):** opportunities with an overdue
next action, a `dm_sent` with nothing after it for 7 days **(my call)**, a
stage of `contacted` with no `dm_sent` logged.

**Slack summary:** counts approved/rejected with reasons grouped, the
follow-up list with console links, and a failure message if the run failed.

## Order of work (each its own plan and PR)

1. 30-day sessions (1a) — small, immediate relief.
2. `crm-editor` group and `crm-import` capability (Part 2) — unblocks the team.
3. Review holding area + connector + keys (Part 3).
4. Morning audit (Part 4).
5. Passkeys (1b), starting with the dev-pool check.

## Left to the builder

Table and column names, MCP library, key format and hashing, page layout of the
key management and review lists, the audit's prompt wording, the Slack message
layout, and how platform-api's queues learn to exclude pending/rejected leads.
