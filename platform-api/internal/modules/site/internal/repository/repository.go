// Package repository is the site module's SQL. The CRM statements are the
// console's (apps/console/lib/db/crm-writes.ts, crm-write-repo.ts) so the rows
// written are the rows the console reads; the waitlist statements are
// apps/web/lib/db/product-waitlist.ts.
package repository

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// Tx is the subset of a transaction these writes need.
type Tx interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// Source labels what the CRM rows came from. crm_contacts.source and
// crm_opportunities.source are free text with no constraint, so no migration.
const Source = "website-contact"

// LawfulBasis is what a form fill is: the person wrote to us. The value is the
// console's own "consent" (crm-provenance.ts), the one meaning an opt-in.
const LawfulBasis = "consent"

// LockEmail serialises concurrent submissions from one address for the
// transaction, so two identical posts cannot both miss the duplicate check and
// then collide on the unique email index.
func LockEmail(ctx context.Context, tx Tx, email string) error {
	_, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('site-contact:' || $1, 0))`, email)
	return err
}

// Existing is a contact already in the CRM.
type Existing struct{ ContactID, OrganisationID string }

// ContactByEmail finds a contact by the console's own identity key, nil when
// there is none.
func ContactByEmail(ctx context.Context, tx Tx, email string) (*Existing, error) {
	var e Existing
	err := tx.QueryRow(ctx,
		`SELECT id::text, organisation_id::text FROM crm_contacts WHERE lower(email) = $1`, email).
		Scan(&e.ContactID, &e.OrganisationID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return &e, err
}

// HasRecentMessage reports whether this exact message was already filed on the
// organisation within the last 24 hours.
func HasRecentMessage(ctx context.Context, tx Tx, organisationID, hash string) (bool, error) {
	var found bool
	err := tx.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM crm_activities
		                 WHERE organisation_id = $1
		                   AND metadata->>'site_contact_hash' = $2
		                   AND occurred_at > now() - interval '24 hours')`,
		organisationID, hash).Scan(&found)
	return found, err
}

// InsertOrganisation creates the organisation, country unknown (the form has
// no location).
func InsertOrganisation(ctx context.Context, tx Tx, name string) (string, error) {
	var id string
	err := tx.QueryRow(ctx,
		`INSERT INTO crm_organisations (name) VALUES ($1) RETURNING id::text`, name).Scan(&id)
	return id, err
}

// InsertContact creates the organisation's primary contact. sourced_at is when
// we obtained the row, so it is now() here and not an input.
func InsertContact(ctx context.Context, tx Tx, organisationID, name, email string) (string, error) {
	var id string
	err := tx.QueryRow(ctx,
		`INSERT INTO crm_contacts
		   (organisation_id, name, email, is_primary, source, sourced_at, lawful_basis)
		 VALUES ($1, NULLIF($2, ''), $3, true, $4, now(), $5)
		 RETURNING id::text`,
		organisationID, name, email, Source, LawfulBasis).Scan(&id)
	return id, err
}

// DueNow brings the organisation's newest open opportunity due now without
// overwriting an operator's own follow-up note or pulling a due date later, or
// opens one when it has none (a won or lost customer writing in).
func DueNow(ctx context.Context, tx Tx, organisationID, note string) (string, error) {
	var id string
	err := tx.QueryRow(ctx,
		`UPDATE crm_opportunities
		    SET next_action_at = LEAST(next_action_at, now()),
		        next_action_note = COALESCE(next_action_note, $2), updated_at = now()
		  WHERE id = (SELECT id FROM crm_opportunities
		               WHERE organisation_id = $1 AND voided_at IS NULL
		                 AND stage NOT IN ('won', 'lost')
		               ORDER BY created_at DESC LIMIT 1)
		  RETURNING id::text`, organisationID, note).Scan(&id)
	if err == nil {
		return id, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return "", err
	}
	err = tx.QueryRow(ctx,
		`INSERT INTO crm_opportunities (organisation_id, source, next_action_at, next_action_note)
		 VALUES ($1, $2, now(), $3) RETURNING id::text`, organisationID, Source, note).Scan(&id)
	return id, err
}

// InsertNote files the message on the organisation's timeline. A `note`, not
// an inbound-email kind: those advance the contact clock and would reschedule
// the follow-up this write has just made due.
func InsertNote(ctx context.Context, tx Tx, organisationID, opportunityID, contactID, body, hash string) error {
	_, err := tx.Exec(ctx,
		`INSERT INTO crm_activities (organisation_id, opportunity_id, contact_id, kind, actor, body, metadata)
		 VALUES ($1, $2, $3, 'note', $4, $5, jsonb_build_object('site_contact_hash', $6::text))`,
		organisationID, opportunityID, contactID, Source, body, hash)
	return err
}

// Subscribe records a signup: idempotent per (product, lower(email)), and a
// repeat clears an earlier unsubscribe.
func Subscribe(ctx context.Context, tx Tx, productSlug, email, name, source string) error {
	_, err := tx.Exec(ctx,
		`INSERT INTO product_waitlist (product_slug, email, name, source)
		 VALUES ($1, $2, NULLIF($3, ''), $4)
		 ON CONFLICT (product_slug, lower(email)) DO UPDATE SET
		   name            = COALESCE(NULLIF(EXCLUDED.name, ''), product_waitlist.name),
		   unsubscribed_at = NULL,
		   updated_at      = now()`,
		productSlug, email, name, source)
	return err
}

// ErrUnknownToken: no subscription has this token.
var ErrUnknownToken = errors.New("unknown unsubscribe token")

// Unsubscribe honours an unsubscribe link.
func Unsubscribe(ctx context.Context, tx Tx, token string) error {
	var id string
	err := tx.QueryRow(ctx,
		`UPDATE product_waitlist SET unsubscribed_at = now(), updated_at = now()
		  WHERE unsubscribe_token = $1::uuid RETURNING id::text`, token).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrUnknownToken
	}
	if err != nil {
		return fmt.Errorf("unsubscribing: %w", err)
	}
	return nil
}

// MessagesToday counts the site messages filed on the organisation in the last
// 24 hours: the per-address cap's input.
func MessagesToday(ctx context.Context, tx Tx, organisationID string) (int, error) {
	var n int
	err := tx.QueryRow(ctx,
		`SELECT count(*) FROM crm_activities
		  WHERE organisation_id = $1 AND metadata ? 'site_contact_hash'
		    AND occurred_at > now() - interval '24 hours'`, organisationID).Scan(&n)
	return n, err
}

// ErasureKeyMissing reports the fail-closed case of the console's guard: no
// CRM_ERASURE_HASH_KEY while erasures exist, so "not erased" cannot be proven.
func ErasureKeyMissing(ctx context.Context, tx Tx) (bool, error) {
	var any bool
	err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM crm_erased_identifiers)`).Scan(&any)
	return any, err
}

// IsErased reports whether the identifier hash was recorded by an erasure.
func IsErased(ctx context.Context, tx Tx, hash string) (bool, error) {
	var found bool
	err := tx.QueryRow(ctx,
		`SELECT EXISTS (SELECT identifier_hash FROM crm_erased_identifiers WHERE identifier_hash = ANY($1::text[]) LIMIT 1)`,
		[]string{hash}).Scan(&found)
	return found, err
}

// IsSuppressed is the console's isSuppressed for an email.
func IsSuppressed(ctx context.Context, tx Tx, email string) (bool, error) {
	var found bool
	err := tx.QueryRow(ctx,
		`SELECT EXISTS (SELECT id FROM crm_suppressions WHERE lower(email) = lower($1) LIMIT 1)`, email).Scan(&found)
	return found, err
}
