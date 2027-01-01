// Package auth verifies Zitadel tokens and turns them into a Principal the
// modules can authorise against. Kernel, not a module.
//
// ADR-003 D8: two principal types, one issuer. An operator acting through the
// console and a product calling the API directly are proven the same way —
// verify against Zitadel's JWKS, check issuer and audience, read the project
// roles claim. They differ in which roles they hold, not in how they are
// proven.
package auth

import "slices"

// Capability is a role key from the Platform Console project.
//
// # This list is a contract, in two directions
//
// It must match the Zitadel project's role keys, and it must match
// packages/platform-auth/src/capabilities.ts. Three copies of one vocabulary is
// one more than anybody wants, and the alternative — the Go service importing
// the TypeScript package — does not exist. So the list is duplicated and a test
// asserts the shape, which is the same trade httpx makes with go-shared's error
// envelope.
//
// Renaming a value here without renaming it in Zitadel silently revokes
// access: the token keeps carrying the old key and every check for the new one
// denies.
type Capability string

const (
	// Console entry, and nothing else. #261 reduced it to this; it used to mean
	// "may do almost anything", which is how 11 of 14 mutating actions ended up
	// gated on the ticket every operator holds.
	CapRead Capability = "read"

	// Surfaces — WHERE a principal works.
	CapCRM      Capability = "crm"
	CapSupport  Capability = "support"
	CapBilling  Capability = "billing"
	CapPlatform Capability = "platform"

	// Verbs — WHAT may be done, orthogonal to surface. A verb layers on top of
	// surface access rather than replacing it: erasing a contact needs `crm`
	// AND `hard-delete`.
	CapRespond           Capability = "respond"
	CapRotateCredentials Capability = "rotate-credentials"
	CapAdjustBalance     Capability = "adjust-balance"
	CapExecuteRefund     Capability = "execute-refund"
	CapMassSend          Capability = "mass-send"
	CapHardDelete        Capability = "hard-delete"
	// CapPublishCatalog publishes the plan catalog to Stripe — creating,
	// replacing or archiving Prices.
	//
	// Deliberately NOT folded into CapRotateCredentials, which already covers
	// payment-gateway keys and Stripe settings: holding a credential verb
	// should not imply the ability to change what customers are charged.
	// Different blast radius, different grant. See capabilities.ts, which is
	// the authority this mirrors.
	CapPublishCatalog Capability = "publish-catalog"
	// CapRepoAdmin changes a GitHub repository's visibility or archived state
	// across the organisation. NOT CapRotateCredentials: making a repository
	// public publishes its whole history, which is a different blast radius
	// from rotating a key. See capabilities.ts, which is the authority this
	// mirrors.
	CapRepoAdmin Capability = "repo-admin"
	// CapManageFeatureFlags changes approved product release availability.
	CapManageFeatureFlags Capability = "manage-feature-flags"
	// CapCRMImport is CSV import into the CRM (up to 500 contacts at once),
	// separate from CapCRM so CRM editors work leads one at a time. See
	// capabilities.ts, the authority this mirrors.
	CapCRMImport Capability = "crm-import"

	// CapReadPlanCatalog reads the PUBLISHED plan catalog. Held by a Zitadel
	// service user (a machine), never an operator — a machine enters no
	// console session and works in no surface, so it belongs in neither
	// Surfaces nor Verbs. Granting it must not carry CapBilling's wallets,
	// refunds, payouts and subscription state: a machine created to read
	// prices should not thereby hold the console's entire billing surface.
	// See capabilities.ts, which is the authority this mirrors.
	CapReadPlanCatalog Capability = "read-plan-catalog"

	// CapReadPromoCatalog reads the PUBLISHED promo code catalog — the
	// definitions a merchant's typed code is redeemed against. A machine
	// capability on the same reasoning as CapReadPlanCatalog, and DELIBERATELY
	// separate from it rather than folded in: the two catalogs are granted to
	// different readers, and widening read-plan-catalog to cover promo codes
	// would silently extend every grant already holding it. See
	// capabilities.ts, which is the authority this mirrors.
	CapReadPromoCatalog Capability = "read-promo-catalog"

	// CapProductSupport reaches a product's OWN support tickets — file, read
	// and reply (#152). Held by a Zitadel service user, never an operator.
	//
	// NOT CapSupport. That is an operator SURFACE and capabilities are
	// estate-wide, so granting it to a product's machine would open every
	// other product's ticket queue, with CapRespond beside it opening replies
	// and status changes. See capabilities.ts, which is the authority this
	// mirrors and carries the full reasoning.
	//
	// WHICH product a holder may reach is not encoded in the capability. It
	// comes from the subject->product registry: this answers WHETHER, the
	// registry answers WHICH. It is NOT derived from Principal.Kind — verify.go
	// forbids authorising on that.
	CapProductSupport Capability = "product-support"

	// CapReadAnnouncements reads the PUBLISHED announcements addressed to a
	// product (#152). Held by a Zitadel service user, never an operator.
	//
	// Separate from CapProductSupport for the reason read-promo-catalog is
	// separate from read-plan-catalog: different contracts, granted to
	// different readers. See capabilities.ts, the authority this mirrors.
	CapReadAnnouncements Capability = "read-announcements"

	// CapProductChat lets a product's machine relay its merchants' live support chats. Separate from
	// CapProductSupport so the development role can chat without reaching production tickets.
	CapProductChat Capability = "product-chat"

	// CapReadEntitlements reads the compiled plan-feature entitlement matrix
	// products declare under §8.2 (#618). Held by a Zitadel service user,
	// never an operator.
	//
	// NOT CapBilling. That is an operator SURFACE covering wallets, refunds,
	// payouts and subscription state, and capabilities are estate-wide — so
	// granting it to an unattended machine would hand over every product's
	// revenue in order to let it read a feature matrix.
	//
	// The direction is the mirror of the machine capabilities above: those let
	// a product read a console contract; this lets a console-side machine read
	// what a product declares. Separate from CapReadPlanCatalog for the reason
	// read-promo-catalog is separate from read-plan-catalog: a published price
	// list and an entitlement matrix are different contracts granted to
	// different readers. See capabilities.ts, which is the authority this
	// mirrors.
	CapReadEntitlements Capability = "read-entitlements"

	// CapSiteIntake submits marketing-site leads. Held by the site's intake
	// Lambda (an IAM service principal), never an operator, and separate from
	// CapCRM so a form handler cannot read the CRM. Mirrors capabilities.ts.
	CapSiteIntake Capability = "site-intake"

	// CapManageMaintenance turns a product's maintenance mode on or off
	// (mark8ly#1576). An operator verb layered on CapPlatform: maintenance
	// blocks checkout and merchant writes, so seeing the switch must not carry
	// flipping it. Mirrors capabilities.ts.
	CapManageMaintenance Capability = "manage-maintenance"

	// CapReadMaintenance reads the caller's own product maintenance state.
	// Held by a product's IAM role, never an operator. Separate from
	// CapReadAnnouncements: announcements inform, maintenance changes app
	// behaviour. Mirrors capabilities.ts.
	CapReadMaintenance Capability = "read-maintenance"

	// CapManageDevelopment starts and stops a product's development
	// environment. An operator verb layered on CapPlatform. Mirrors
	// capabilities.ts.
	CapManageDevelopment Capability = "manage-development"

	// CapKillSwitch flips an app off from the console's Billing page. The
	// one operator verb super-admin does not hold: only the kill-switch
	// Cognito group grants it. Mirrors capabilities.ts.
	CapKillSwitch Capability = "kill-switch"
)

// Capabilities is every known role key, in the order capabilities.ts declares
// them. Order is asserted so a drift between the two files is a failing test
// rather than a discovery in production.
var Capabilities = []Capability{
	CapRead,
	CapCRM, CapSupport, CapBilling, CapPlatform,
	CapRespond, CapRotateCredentials, CapAdjustBalance,
	CapExecuteRefund, CapMassSend, CapHardDelete, CapPublishCatalog, CapRepoAdmin, CapManageFeatureFlags,
	CapCRMImport,
	CapReadPlanCatalog, CapReadPromoCatalog, CapProductSupport,
	CapReadAnnouncements, CapProductChat, CapReadEntitlements, CapSiteIntake,
	CapManageMaintenance, CapReadMaintenance, CapManageDevelopment,
	CapKillSwitch,
}

// Surfaces say where a principal works.
var Surfaces = []Capability{CapCRM, CapSupport, CapBilling, CapPlatform}

// Verbs say what a principal may do.
var Verbs = []Capability{
	CapRespond, CapRotateCredentials, CapAdjustBalance,
	CapExecuteRefund, CapMassSend, CapHardDelete, CapPublishCatalog, CapRepoAdmin, CapManageFeatureFlags,
	CapCRMImport, CapManageMaintenance, CapManageDevelopment, CapKillSwitch,
}

// Machines are capabilities held by a service identity, never an operator.
//
// A third bucket, not a subset of Surfaces or Verbs: those two describe an
// operator's console session — where they work, what they may do there. A
// machine holds neither concept, so forcing it into one would misstate what
// it is rather than clarify it. Mirrors MACHINE_CAPABILITIES in
// capabilities.ts.
var Machines = []Capability{
	CapReadPlanCatalog, CapReadPromoCatalog, CapProductSupport, CapReadAnnouncements, CapProductChat,
	CapReadEntitlements, CapSiteIntake, CapReadMaintenance,
}

func known(c Capability) bool {
	return slices.Contains(Capabilities, c)
}

// toCapabilities narrows arbitrary role strings from a token.
//
// Unknown roles are DROPPED, matching toCapabilities() in capabilities.ts. A
// role this service does not recognise cannot be checked meaningfully, and
// keeping it invites code elsewhere to match on a string nothing sanctioned.
//
// The consequence is worth stating because it is not obvious: a typo'd role key
// in Zitadel presents as "this principal holds nothing" and denies, rather than
// as an error naming the typo.
func toCapabilities(roles []string) []Capability {
	out := make([]Capability, 0, len(roles))
	for _, r := range roles {
		c := Capability(r)
		if known(c) {
			out = append(out, c)
		}
	}
	return out
}
