# Maintenance mode API

For mark8ly (mark8ly#1576), and any product that later adopts it. An operator
switches maintenance on in the Tesserix console (`/mark8ly/maintenance`). The
product polls `GET /v1/maintenance` and closes the surfaces the response names.
Switching it off reopens them on the product's next poll. No deploy is needed
in either direction.

This is separate from `GET /v1/announcements`. Announcements only inform.
Maintenance changes what the product does: it blocks checkout and writes.

## Request

```
GET /v1/maintenance
```

- **Host:** the same IAM-only platform-api Lambda function URL that mark8ly
  already calls for announcements (`TESSERIX_PLATFORM_API.url` in mark8ly's
  `infra/aws/sst.config.ts`).
- **Auth:** sign the request with SigV4 for service `lambda`, exactly as you do
  for `/v1/announcements`. Do not send a bearer token or any shared secret. A
  signed request that also carries `Authorization: Bearer …` is refused by the
  function URL.
- **Capability:** the calling role needs `read-maintenance`. Today only
  `mark8ly-production-admin-server` holds it (see "Which roles can call it"
  below).
- **Product:** taken from the calling role's scope. The endpoint accepts **no
  query parameters at all**. Sending `?product=` (or any other parameter) gets
  a `400`.

## Response

`200 OK`, `Cache-Control: max-age=30`

```json
{
  "success": true,
  "data": {
    "maintenance": {
      "active": true,
      "surfaces": ["storefront", "admin", "onboarding"],
      "message": "We're upgrading the store. Back shortly.",
      "ends_at": "2026-12-24T14:00:00Z",
      "updated_at": "2026-12-24T12:01:07Z"
    }
  },
  "timestamp": "2026-12-24T12:01:30Z",
  "request_id": "…"
}
```

This is the same envelope as `/v1/announcements`. Read `data.maintenance`.

| Field | Type | Meaning |
|---|---|---|
| `active` | bool | Whether maintenance is on. |
| `surfaces` | string[] | Any of `storefront`, `admin`, `onboarding`, always in that order. Empty when `active` is false. Never empty when `active` is true. |
| `message` | string or null | The operator's public message, 1 to 280 characters. `null` means: show your own default copy. Always `null` when off. |
| `ends_at` | RFC 3339 or null | The expected end, **for display only**. The API never switches maintenance off when this time passes. It can be in the past if work overruns, so stay in maintenance until `active` is false. Always `null` when off. |
| `updated_at` | RFC 3339 or null | When the state last changed. `null` only if maintenance has never been set for this product. |

When off, the response looks like this:

```json
{ "success": true, "data": { "maintenance": { "active": false, "surfaces": [], "message": null, "ends_at": null, "updated_at": "2026-12-24T15:30:00Z" } }, "timestamp": "…" }
```

Who made a change is never included in this response.

All timestamps are UTC.

### What each surface means (what mark8ly implements)

- `storefront`: show the "back soon" page and block checkout.
- `admin`: show a banner and refuse writes.
- `onboarding`: pause new sign-ups.

## Errors and fail-open

Errors use the standard platform-api error envelope
(`{ "success": false, "error": { … }, … }`), with no `data` and no
`maintenance` object:

| Status | When |
|---|---|
| 400 | A query parameter was sent. |
| 401 / 403 | The request is unsigned or wrongly signed, the role lacks `read-maintenance`, or the role is not scoped to a product. |
| 500 | platform-api could not read the state (for example, the database is unavailable). |

**mark8ly fails open.** Treat any non-200 response, a timeout, or a body you
cannot parse as "not in maintenance". The API is built so this is always safe:
no error path returns `active: true`, and error responses do not carry
`max-age`. The server tests pin this
(`platform-api/internal/modules/maintenance/internal/handler/handler_test.go`).

## Polling and caching

- Poll every 30 to 60 seconds per server, and cache the last good answer for
  up to 30 seconds, as `Cache-Control` says.
- To meet "restored within about a minute", poll every 30 seconds and don't
  cache longer than `max-age`. The worst case is then about 60 seconds.
- Use a short client timeout (2 to 3 seconds is plenty) and fall back to open
  on timeout.
- Each poll is one Lambda invocation and one indexed database read.

## Which roles can call it

The platform-api resource policy only admits mark8ly roles that it names, and
each one gets an explicit capability list (`infra/aws/sst.config.ts`,
`mark8lyCallers`).

- **Admin server** (`mark8ly-production-admin-server`): holds
  `read-maintenance` from this change. Live once it is deployed.
- **Storefront and onboarding servers:** these are separate Next.js apps, and
  their roles do not have pinned names yet, so platform-api cannot name them.
  To let them poll directly:
  1. In mark8ly, pin their production role names and give each the existing
     `tesserixInvoke` permission (deploy this first, because IAM rejects a
     resource policy that names a role that doesn't exist yet).
  2. In tesserix-home, add those names to `MARK8LY_PRODUCTION.roles`, then add
     each one to `mark8lyCallers` with `["read-maintenance"]` only.

  Alternatively, mark8ly can have one server poll and share the state
  internally. That choice is mark8ly's to make.

## Operator side (for reference)

These endpoints are for console operators only. Product roles get `403`.

- `GET /v1/maintenance/{product}` returns the current state and the newest 50
  changes, including who made each change. Needs `platform`.
- `PUT /v1/maintenance/{product}` sets the state. The body is
  `{ "active", "surfaces", "message", "ends_at" }`. Needs `platform` **and**
  `manage-maintenance` (super-admin only). It accepts an `Idempotency-Key`
  header. The change is stored as a new row in `product_maintenance_changes`,
  together with a `maintenance.on`, `maintenance.off` or `maintenance.edit`
  row in `console_audit_log`, in one transaction.

`{product}` must be a product declared in `PRODUCT_SCOPE_PRODUCTS`. Any other
value gets `404`.

## Testing from mark8ly development

At the moment there is **no non-production platform-api**. The platform SST app
has a single stage (`production`), and mark8ly development has no
`TESSERIX_PLATFORM_API` URL. Don't point mark8ly development at production to
test this: switching maintenance on there would close production mark8ly.

To give mark8ly development an endpoint of its own, the platform side would
need:

1. **A `development` stage of the platform app.** Add it to `ACCOUNTS`
   (ideally a separate AWS account, or at least separately named resources),
   `CONSOLE_ORIGINS` and `GOOGLE_SIGNIN` in `infra/aws/sst.config.ts`, with its
   own SSM parameters under `/tesserix-platform/development/…`.
2. **Its own database.** Use a `tesserix_admin`-shaped database that is not
   production's, and let the Migrate Lambda apply the migrations, including
   `0066_product_maintenance.sql`. The foundation outputs (`/platform/postgres/…`)
   currently point at the shared production Postgres, so this needs either a
   dev Postgres from aws-foundation or a separate database and role on an
   existing non-production instance.
3. **A development platform-api function** with an IAM function URL, whose
   `IAM_PRINCIPALS` and resource policy name mark8ly's development roles
   (`MARK8LY_DEVELOPMENT`, account 737498657979) with `read-maintenance`, and
   `PRODUCT_SCOPE_PRODUCTS=mark8ly`.
4. **A way to flip the switch in development.** The simplest option is a
   development console stage with its own Cognito pool. Alternatively, call
   `PUT /v1/maintenance/mark8ly` on the development API with a development
   operator token.
5. **On mark8ly's side:** a development value for the platform-api URL, and
   `tesserixInvoke` on the development roles, pointing at the development
   function's ARN.

Until that exists, mark8ly can test its handling with a local stub that
returns the JSON above, including the error and timeout cases.
