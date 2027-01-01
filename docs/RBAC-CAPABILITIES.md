# Who can do what in the console

The mapping #266 (R6.3) asks for: every surface and the capability that guards
it, and every operator and what Zitadel actually grants them. It is the record
and, as #266 puts it, *"the first time anyone will see, in one place, who can
do what"* — so it is also the review.

Read against `packages/console-core/src/routes.ts`, which is the source of
truth. If this file and that table disagree, the table is right and this file
is stale.

**Verified against production Zitadel on 2026-09-04**, project
`platform-console` (`386377618200461939`), org `TESSERIX`
(`386377229942128837`).

## Operators, as granted today

| Login | Capabilities held |
|---|---|
| `mahesh.sangawar@gmail.com` | all 12 human capabilities, plus `repo-admin` |
| `samyak.rout@gmail.com` | all 12 human capabilities |
| `unidevidp@gmail.com` | all 12, plus `read-plan-catalog` |
| `mark8ly-catalog-reader` *(machine)* | `read-plan-catalog`, `read-promo-catalog` |

The 12: `read`, `platform`, `crm`, `support`, `respond`, `billing`,
`mass-send`, `hard-delete`, `rotate-credentials`, `publish-catalog`,
`adjust-balance`, `execute-refund`.

**So nobody is narrow yet, and enforcement currently refuses nothing.** That
is why #262 could ship ahead of this issue without locking anyone out — R6.1
("grant first") was already satisfied. It is also why the switch below matters:
the first time a grant is narrowed is the first time the gate can bite.

`repo-admin` is a 13th human capability, added for the repositories surface
(`/platform/repos`). It gates platform-api's `POST /v1/repos/visibility` and
`POST /v1/repos/archive`, beside `platform`. **Created on the Platform Console
project and granted to `mahesh.sangawar@gmail.com` on 2026-10-15**; it is not
in the "all 12" above, and no other operator holds it. Without it the
repositories page reads but offers no changes, and the API answers 403.
Operators must sign in again after the grant, because roles are copied into
the session at login.

`read-plan-catalog` is a MACHINE capability. No route requires it, and no
human needs it; `mark8ly-catalog-reader` uses it to pull the plan catalog.

`read-promo-catalog` (tesserix-home#521) is the second machine capability, and
it guards `GET /api/v1/promo-catalog`. **Created and granted to
`mark8ly-catalog-reader` on 2026-09-04**, verified against production: a token
for that service user carries exactly `["read-plan-catalog",
"read-promo-catalog"]` and the endpoint answers `200`. It is deliberately NOT
implied by `read-plan-catalog`: reading published prices and enumerating every
promo code in the estate are different grants, and folding them together would
silently widen the grant `mark8ly-catalog-reader` already holds.

`product-support` (tesserix-home#152) is the third machine capability, and the
first that is not a catalog read: it lets a product reach **its own** support
tickets — file, list, read and reply. It is deliberately NOT `support`, which
is an operator surface and estate-wide: granting that to a product's machine
would open every other product's queue, and `respond` beside it would open
replying to and re-statusing them.

**WHICH product a holder may reach is not in the capability.** Capabilities are
estate-wide (§7), so the product comes from a subject->product registry in
deployment configuration — `PRODUCT_SCOPE_PRODUCTS` plus
`PRODUCT_SCOPE_<SLUG>_SUBJECTS`, read by
`platform-api/internal/platform/productscope`. The capability answers WHETHER,
the registry answers WHICH, and a holder absent from the registry is **refused**
rather than defaulted to the estate.

It is emphatically not derived from `Principal.Kind`, which
`platform-auth/verify.go` forbids authorising on.

**NOT YET CREATED OR GRANTED IN ZITADEL.** Until the role exists on the Platform
Console project and is granted to a service user, the tickets routes answer 403
to any machine caller — which is the correct answer, not a bug in the route. The
operator path is unaffected. What a product machine may do once granted:

| Route | Operator | Machine holding `product-support` |
|---|---|---|
| `POST /v1/tickets` | **refused** — no product of their own to file into | files for the product in its scope, never one it names |
| `GET /v1/tickets`, `/{id}` | whole estate | its own product, **and only the tenant it names** |
| `GET /v1/tickets/summary` | whole estate | **refused** — no tenant dimension, and no product asks for it |
| `POST /v1/tickets/{id}/replies` | needs `support` + `respond` | allowed for the tenant it names; must say which merchant it relays; may not carry a status transition |
| `PATCH /v1/tickets/{id}` | needs `support` + `respond` | **refused** |

**Two scopes, two sources.** The PRODUCT is enforced from configuration and the
caller cannot influence it. The TENANT is asserted by the caller in `?tenant=`
or `tenant_id`, and is REQUIRED of a machine — the same trust model apps/web
has today, where mark8ly authenticates its own merchant and forwards which
tenant that merchant belongs to. What a machine may not do is decline to say:
apps/web requires `?tenant_id=` on every internal ticket route because
"without that check, any tenant holding the shared bearer could read any other
tenant's tickets", and product scoping alone reproduces that hole one level
down.

`read-announcements` (tesserix-home#152) is the fourth machine capability, and
it guards `GET /v1/announcements` — the broadcasts a product shows its
merchants. **NOT YET CREATED OR GRANTED IN ZITADEL**; until it is, that route
answers 403 to every caller, which is the correct answer.

Deliberately SEPARATE from `product-support`, on the reasoning that keeps
`read-promo-catalog` out of `read-plan-catalog`: a product showing a
maintenance banner has no business reading its merchants' support tickets, and
folding them together would widen a grant already made. Which product's
announcements a holder sees comes from the same subject->product registry.

There is no `product` parameter on that route and no tenant: announcements are
a broadcast filtered by the tenant's LIFECYCLE STATUS, so the tickets module's
tenant rule does not apply and is deliberately not reused.

**A reply says who it is from.** A machine's reply is recorded as the MERCHANT
it names (`author_name`, optional `author_email` and `author_user_id`), never as
the platform; an operator's stays "Tesserix Support" and may not supply an
author. A merchant's reply to a `resolved` ticket reopens it — decided by the
server from the ticket's state, never asserted by the caller — and a merchant
may not reply to a `closed` one. All three match apps/web.

`read-entitlements` (tesserix-home#618) is the fifth machine capability, and
the first whose holder is a CONSOLE-side machine rather than a product's. It
does not guard a route of its own: it is an ALTERNATIVE way into
`GET /v1/billing/entitlements`, which an operator still reaches through
`billing`. **NOT YET CREATED OR GRANTED IN ZITADEL**; until it is, that
capability admits nobody and the route answers 403 to every machine caller,
which is the correct answer rather than a bug. The operator path is unaffected.

It exists because entitlement parity cannot run unattended. Everything reaching
platform-api resolves the OPERATOR's token from their session, and the nightly
CronJob has none — so parity only runs when someone presses a button, unlike
price parity, which reads Stripe and Postgres and has machine identities for
both.

Deliberately NOT `billing` widened to machines. `billing` is an operator
surface covering subscriptions, trials and coupon writes, and capabilities are
estate-wide (§7) — so granting it to an unattended identity would hand over
every product's revenue in order to read a feature matrix. The two sibling
reads on that surface keep the `billing`-only gate for the same reason: they
have no machine caller, and offering one would widen a grant nobody asked for.

Whoever provisions it should note the grant is still real: a holder can read
every product's entitlement matrix, because the capability answers WHETHER and
nothing here answers WHICH. It must be a service user of its own and not the
identity the operator path uses.

### Minting a machine token to test either endpoint

The scope matters more than it looks, and getting it wrong costs an hour. Three
variants were measured against production Zitadel:

| scope | audience | roles claim |
|---|---|---|
| `openid …:{projectId}:aud` | correct | **NONE** |
| `openid …:{projectId}:aud urn:zitadel:iam:org:projects:roles` | correct | correct |
| `openid urn:zitadel:iam:org:projects:roles` | **wrong** (the client id) | NONE |

Only the middle one works:

```bash
curl -s -X POST https://auth.tesserix.app/oauth/v2/token \
  -u "$CLIENT_ID:$CLIENT_SECRET" \
  -d grant_type=client_credentials \
  --data-urlencode 'scope=openid urn:zitadel:iam:org:project:id:386377618200461939:aud urn:zitadel:iam:org:projects:roles'
```

**A token minted without the roles scope fails with `401`, not `403`**, which
is the part that misleads. `verifyMachineAuthHeader` derives `orgId` from
inside the roles claim, so a token with no roles fails the `isInternal` check,
and the catch block wraps any failure as `MachineTokenError`. The token
verifies perfectly against the JWKS and still answers 401 — indistinguishable
from a bad credential, so it reads as "my token is wrong" rather than "my scope
is wrong". Credentials for `mark8ly-catalog-reader` live in the
`mark8ly-console-catalog` secret in the `mark8ly` namespace.

## Surfaces, by capability

Retired routes are omitted. *pending* means the surface is declared but not yet
built — it still carries its capability, so it is gated the day it ships.

### `read` — console entry, and the shell

`read` guards no surface, by design: `routes.test.ts` holds an invariant that no
route may resolve to it, because a surface gated on the ticket every operator
already holds is not gated at all.

It does guard **the landing page**. `capabilityForPath("/")` returns `read`
because `safeReturnPath` sends every fresh sign-in to `/`, and an operator who
could not load it would be locked out of the console entirely — including out
of the surfaces they do hold. The shell is not a surface.

### `platform` — 26 surfaces

`/` *(dashboard content; the shell itself is `read`)*, `/platform/ai-usage`,
`/platform/apps`, `/platform/audit-log`, `/platform/custom-domains`,
`/platform/databases`, `/platform/health`, `/platform/identity-lookup`,
`/platform/inbox`, `/platform/notifications`, `/platform/observability`,
`/platform/onboarding`, `/platform/onboarding/sessions`, `/platform/outbox`,
`/platform/secrets`, `/platform/secrets/new`, `/platform/secrets/reviews`,
`/platform/settings`, `/platform/tenants`, `/platform/tools`,
`/platform/uptime`, `/kora`, `/kora/ai-metrics`, `/kora/foods`, `/kora/users`,
`/mark8ly/migration-fast-path`

### `crm` — 5 surfaces

`/platform/crm`, `/platform/crm/organisations`,
`/platform/crm/suppressions`, `/platform/crm/templates`,
`/platform/lead-templates`

### `crm-import` — 1 surface

`/platform/crm-import` (CSV import, preview and commit). Held by super-admin;
the `crm-editor` group (`read` + `crm`) does not hold it.

### `billing` — 2 surfaces

`/platform/billing` (what each client and Tesserix app costs to run) and
`/platform/costs` (the AWS bill per account and product).

### One surface each

| Capability | Surface |
|---|---|
| `support` | `/platform/tickets` |
| `respond` | `/platform/live-chat` |
| `mass-send` | `/platform/announcements` |
| `hard-delete` | `/platform/gdpr` |
| `rotate-credentials` | `/platform/break-glass` |

`hard-delete` is also a **verb** on `/mark8ly/tenants`: "Delete store…" on a
suspended row (#722) is offered only to a session holding it, and the server
actions and platform-api's `GET /v1/tenants/{id}/purge/preview` and
`POST /v1/tenants/{id}/purge` each require `platform` AND `hard-delete`.
platform-api also refuses unless mark8ly reports the store as suspended.

`manage-maintenance` is a **verb** on `/mark8ly/maintenance` (mark8ly#1576).
The page itself needs `platform`, so any platform operator can see whether
maintenance is on and the change history. Turning it on, changing it or
turning it off needs `platform` AND `manage-maintenance`, checked by the
server action and by platform-api's `PUT /v1/maintenance/{product}`. Held by
super-admin only.

`manage-development` is a **verb** on the same page's Development tab. Seeing
whether mark8ly development is running needs `platform`; starting or stopping
it needs `platform` AND `manage-development`, checked by the server action,
which dispatches mark8ly's "Development start / stop" workflow. Held by
super-admin only.

`kill-switch` is a **verb** on `/platform/billing`: taking an app offline,
stopping its spend or cutting its AI. It is the one operator capability
super-admin does **not** receive: only the `kill-switch` Cognito group grants
it (Mahesh and Samyak), and personal CRM keys and agent tokens never inherit
it from their owner. Every switch (Cut AI, Offline, Stop spend, Full freeze)
and every Restore checks `billing` AND `kill-switch` live, in the Billing
page's server actions (docs/superpowers/specs/2027-01-01-billing-kill-switches-design.md).
Taking mark8ly offline (and so stopping its spend) also needs
`manage-maintenance`, because platform-api checks it on the maintenance route.

### Capabilities that guard no surface

`publish-catalog`, `adjust-balance`, `execute-refund` are **verbs**, asserted by
actions rather than by routes — #261 took every action off `read` and gave it
its own.

The **machine** capabilities described above guard no console surface either,
and they do not all guard the same kind of thing:

- `read-plan-catalog`, `read-promo-catalog`, `read-announcements`,
  `read-maintenance` and `product-support` each guard a versioned API route —
  a product reading a contract the console publishes. `read-maintenance`
  guards `GET /v1/maintenance` (docs/MAINTENANCE-API.md).
- `read-entitlements` guards **no route of its own**. It is an alternative on
  `GET /v1/billing/entitlements`, which an operator reaches with `billing`;
  the machine capability exists so an unattended caller can reach that one
  route without being handed an operator's estate-wide billing surface.

This list previously named only the first two and was already stale before
`read-entitlements` was added (#618) — `product-support` and
`read-announcements` had been missing. Nothing tests this file, which is why
it drifted; it is the fourth place this vocabulary is written down, after
`capabilities.go`, `capabilities.ts` and platform-api's alias layer.

## What the review shows

**`platform` is two thirds of the console.** 26 of 39 surfaces. A role that
withholds it withholds most of the product, so "narrow" in practice means
"holds `platform` plus some" far more often than it means a small set. If
finer separation is wanted — secrets apart from tenants, say — it needs new
capabilities, not new grants.

**The verb capabilities are the sharp ones.** `hard-delete`,
`rotate-credentials`, `execute-refund` and `adjust-balance` are each held by
every operator today. They are the grants worth narrowing first, because each
guards an irreversible action, and narrowing them costs nobody a surface.

**Everyone is an everything-operator.** There is currently no operator whose
grants describe a job. Until at least one exists, the gate is untested against
real narrowness — the tests cover it, production does not.

## The switch

`CONSOLE_RBAC_ENFORCEMENT=off` on the console deployment turns route
enforcement off: the gate stops refusing and the rail stops hiding, together.
Anything else — unset, empty, a typo — leaves enforcement ON.

It can only ever subtract. It cannot enable enforcement under a provider that
carries no capability claims, because that would refuse every surface to every
operator: both filters fail closed.

**Use it when** a grant narrowed by mistake has locked someone out. The refusal
is a 404 that is deliberately indistinguishable from "never built", so the
symptom will not explain itself — an operator reporting "that page is gone" is
what this looks like from the outside.

**How:** set it in `charts/apps/console/values-prod.yaml` and let ArgoCD sync.
It is a pod restart, not a rebuild.

## Removing the switch (#266 step 7)

A permanent bypass of the check the console exists to perform is exactly what
`internal-access.ts` already warns about for the `google` branch of
`requiresCapability`. This one is meant to go the same way.

**The condition, so it is not left to memory:** remove it once at least one
operator has held a genuinely narrow grant, across a full session lifetime
(7 days), without needing the switch. That is the evidence that grants and
enforcement agree. Until then it stays, and this section is the reminder that
it is not permanent.

Removing it means deleting `enforcesRouteCapabilities`' flag argument and its
test, and unsetting the variable in the chart — the gate then follows
`requiresCapability` alone.
