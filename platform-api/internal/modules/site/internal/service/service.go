// Package service runs the site module's writes, each in one transaction with
// its audit row and idempotency record (internal/platform/write).
package service

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/site/internal/domain"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/site/internal/repository"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/audit"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/idempotency"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/write"
)

// Service performs the module's writes.
type Service struct {
	pool write.Pool
	// erasureKey is CRM_ERASURE_HASH_KEY. A secret: never logged or returned.
	erasureKey string
}

func New(pool write.Pool, erasureKey string) *Service {
	return &Service{pool: pool, erasureKey: erasureKey}
}

// maxPerAddressPerDay is the most distinct messages one known address can file
// in 24 hours; beyond it the submission is dropped quietly.
const maxPerAddressPerDay = 5

// refused is what a dropped submission answers: the same 201 an accepted one
// does, so the form is no oracle for who is suppressed, erased or flooding.
func refused(actor, target string) (any, audit.Entry, int, error) {
	return ContactPayload{Recorded: true},
		audit.Entry{Actor: actor, Action: "site.contact", Target: target, Summary: map[string]int{"refused": 1}}, 201, nil
}

var errErasureGuard = errors.New("erased identifiers exist but CRM_ERASURE_HASH_KEY is not set: cannot prove this address was not erased")

// ContactPayload is the answer to a contact submission.
type ContactPayload struct {
	Recorded  bool `json:"recorded"`
	Duplicate bool `json:"duplicate"`
}

// Contact files a message in the CRM.
//
// A new address gets an organisation, its primary contact (source
// `website-contact`, lawful basis `consent`) and an open opportunity due now.
// A known address (the console's unique key is lower(email)) gets the message
// as a note and its follow-up due now again — never a second organisation. The
// same message from the same address within 24 hours changes nothing, and
// answers 200 rather than 201.
func (s *Service) Contact(ctx context.Context, actor string, c domain.Contact, key *idempotency.Key) (write.Result, error) {
	return write.Perform(ctx, s.pool, key, func(ctx context.Context, tx pgx.Tx) (any, audit.Entry, int, error) {
		if err := repository.LockEmail(ctx, tx, c.Email); err != nil {
			return nil, audit.Entry{}, 0, err
		}
		existing, err := repository.ContactByEmail(ctx, tx, c.Email)
		if err != nil {
			return nil, audit.Entry{}, 0, err
		}
		hash := c.Hash()
		if existing != nil {
			dup, err := repository.HasRecentMessage(ctx, tx, existing.OrganisationID, hash)
			if err != nil {
				return nil, audit.Entry{}, 0, err
			}
			if dup {
				return ContactPayload{Recorded: true, Duplicate: true},
					audit.Entry{Actor: actor, Action: "site.contact", Target: existing.OrganisationID, Summary: map[string]int{"duplicates": 1}},
					200, nil
			}
			// A known address may only add notes, and only so many a day.
			n, err := repository.MessagesToday(ctx, tx, existing.OrganisationID)
			if err != nil {
				return nil, audit.Entry{}, 0, err
			}
			if n > maxPerAddressPerDay {
				return refused(actor, existing.OrganisationID)
			}
		} else {
			// The console's privacy checks before it creates a contact: erased
			// (guard first, so a missing key fails closed) then suppressed.
			erased := false
			if s.erasureKey == "" {
				if blocked, err := repository.ErasureKeyMissing(ctx, tx); err != nil {
					return nil, audit.Entry{}, 0, err
				} else if blocked {
					return nil, audit.Entry{}, 0, errErasureGuard
				}
			} else if erased, err = repository.IsErased(ctx, tx, domain.ErasureHash(s.erasureKey, c.Email)); err != nil {
				return nil, audit.Entry{}, 0, err
			}
			if erased {
				return refused(actor, "")
			}
			suppressed, err := repository.IsSuppressed(ctx, tx, c.Email)
			if err != nil {
				return nil, audit.Entry{}, 0, err
			}
			if suppressed {
				return refused(actor, "")
			}
		}

		summary := map[string]int{"notes": 1}
		var organisationID, contactID string
		if existing != nil {
			organisationID, contactID = existing.OrganisationID, existing.ContactID
		} else {
			if organisationID, err = repository.InsertOrganisation(ctx, tx, c.OrganisationName()); err != nil {
				return nil, audit.Entry{}, 0, err
			}
			if contactID, err = repository.InsertContact(ctx, tx, organisationID, c.Name(), c.Email); err != nil {
				return nil, audit.Entry{}, 0, err
			}
			summary = map[string]int{"organisations": 1, "notes": 1}
		}

		label := "[" + repository.Source + "]"
		followUp := "Reply to the website enquiry"
		if c.Interest != "" {
			label = "[" + repository.Source + " · " + c.Interest + "]"
			followUp += " (" + c.Interest + ")"
		}
		opportunityID, err := repository.DueNow(ctx, tx, organisationID, followUp)
		if err != nil {
			return nil, audit.Entry{}, 0, err
		}
		if err := repository.InsertNote(ctx, tx, organisationID, opportunityID, contactID, label+" "+c.Message, hash); err != nil {
			return nil, audit.Entry{}, 0, err
		}
		// Counts only, never the message: it is the sender's words.
		return ContactPayload{Recorded: true},
			audit.Entry{Actor: actor, Action: "site.contact", Target: organisationID, Summary: summary}, 201, nil
	})
}

// SubscribePayload is the answer to a waitlist signup.
type SubscribePayload struct {
	Subscribed bool `json:"subscribed"`
}

// Subscribe records a waitlist signup. Idempotent by nature, so a repeat is
// the same answer rather than an error.
func (s *Service) Subscribe(ctx context.Context, actor string, sub domain.Subscriber, key *idempotency.Key) (write.Result, error) {
	return write.Perform(ctx, s.pool, key, func(ctx context.Context, tx pgx.Tx) (any, audit.Entry, int, error) {
		if err := repository.Subscribe(ctx, tx, sub.ProductSlug, sub.Email, sub.Name, sub.Source); err != nil {
			return nil, audit.Entry{}, 0, err
		}
		// No target and no address: the audit row says a signup happened, the
		// waitlist table holds who.
		return SubscribePayload{Subscribed: true},
			audit.Entry{Actor: actor, Action: "site.waitlist_subscribe", Summary: map[string]int{"subscribers": 1}}, 200, nil
	})
}

// ErrUnknownToken is returned for a token no subscription holds.
var ErrUnknownToken = repository.ErrUnknownToken

// Unsubscribe honours an unsubscribe token. An unknown one writes nothing,
// audit row included.
func (s *Service) Unsubscribe(ctx context.Context, actor, token string) error {
	_, err := write.Perform(ctx, s.pool, nil, func(ctx context.Context, tx pgx.Tx) (any, audit.Entry, int, error) {
		if err := repository.Unsubscribe(ctx, tx, token); err != nil {
			return nil, audit.Entry{}, 0, err
		}
		return struct{}{},
			audit.Entry{Actor: actor, Action: "site.waitlist_unsubscribe", Summary: map[string]int{"subscribers": 1}}, 200, nil
	})
	return err
}
