// Package domain is the site module's input rules: the zod schemas of
// apps/web/app/api/{contact,waitlist}/route.ts, ported with the same trimming,
// lower-casing and limits. Pure, so they are checked without a database.
package domain

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"
)

// ErrInvalid is any refusal of a submission; its message names the field.
var ErrInvalid = errors.New("invalid input")

func invalid(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrInvalid, fmt.Sprintf(format, args...))
}

// ContactInput is the form as the site posts it.
type ContactInput struct {
	FirstName string `json:"firstName"`
	LastName  string `json:"lastName"`
	Email     string `json:"email"`
	Company   string `json:"company"`
	Interest  string `json:"interest"`
	Message   string `json:"message"`
}

// Contact is a validated, normalised submission.
type Contact struct {
	FirstName, LastName, Email, Company, Interest, Message string
}

// Name is the person's full name as the form spells it.
func (c Contact) Name() string {
	return strings.TrimSpace(c.FirstName + " " + c.LastName)
}

// OrganisationName is the company, or the person when they gave none: a CRM
// organisation is found by name, so it cannot be blank.
func (c Contact) OrganisationName() string {
	if c.Company != "" {
		return c.Company
	}
	return c.Name()
}

// Hash identifies this message from this person, for the 24h duplicate check.
func (c Contact) Hash() string {
	sum := sha256.Sum256([]byte(c.Email + "\x00" + c.Message))
	return hex.EncodeToString(sum[:])
}

// ParseContact applies the contact schema: firstName 1..100, lastName ≤100,
// email valid, company ≤200, interest ≤100, message 1..10000, all trimmed.
func ParseContact(in ContactInput) (Contact, error) {
	c := Contact{
		FirstName: strings.TrimSpace(in.FirstName),
		LastName:  strings.TrimSpace(in.LastName),
		Email:     strings.ToLower(strings.TrimSpace(in.Email)),
		Company:   strings.TrimSpace(in.Company),
		Interest:  strings.TrimSpace(in.Interest),
		Message:   strings.TrimSpace(in.Message),
	}
	switch {
	case c.FirstName == "":
		return Contact{}, invalid("First name is required")
	case tooLong(c.FirstName, 100):
		return Contact{}, invalid("First name must be at most 100 characters")
	case tooLong(c.LastName, 100):
		return Contact{}, invalid("Last name must be at most 100 characters")
	case !ValidEmail(c.Email):
		return Contact{}, invalid("Valid email is required")
	case tooLong(c.Company, 200):
		return Contact{}, invalid("Company must be at most 200 characters")
	case tooLong(c.Interest, 100):
		return Contact{}, invalid("Interest must be at most 100 characters")
	case c.Message == "":
		return Contact{}, invalid("Message is required")
	case tooLong(c.Message, 10_000):
		return Contact{}, invalid("Message must be at most 10000 characters")
	}
	return c, nil
}

// WaitlistInput is the signup as the site posts it. Source is a pointer so
// "absent" falls back to the default.
type WaitlistInput struct {
	ProductSlug string  `json:"productSlug"`
	Email       string  `json:"email"`
	Name        string  `json:"name"`
	Source      *string `json:"source"`
}

// Subscriber is a validated signup.
type Subscriber struct {
	ProductSlug, Email, Name, Source string
}

var slugShape = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*$`)

// ParseWaitlist applies the waitlist schema: productSlug 1..64, email valid,
// name ≤120, source ≤60 (default "product-page"). The slug must also look like
// one: whether it names a real product is the caller's check, see site.go.
func ParseWaitlist(in WaitlistInput) (Subscriber, error) {
	s := Subscriber{
		ProductSlug: strings.TrimSpace(in.ProductSlug),
		Email:       strings.ToLower(strings.TrimSpace(in.Email)),
		Name:        strings.TrimSpace(in.Name),
		Source:      "product-page",
	}
	if in.Source != nil {
		if src := strings.TrimSpace(*in.Source); src != "" {
			if tooLong(src, 60) {
				return Subscriber{}, invalid("Source must be at most 60 characters")
			}
			s.Source = src
		}
	}
	switch {
	case s.ProductSlug == "" || tooLong(s.ProductSlug, 64) || !slugShape.MatchString(s.ProductSlug):
		return Subscriber{}, invalid("Product slug must be 1 to 64 characters of a-z, 0-9 and -")
	case !ValidEmail(s.Email):
		return Subscriber{}, invalid("Enter a valid email address")
	case tooLong(s.Name, 120):
		return Subscriber{}, invalid("Name must be at most 120 characters")
	}
	return s, nil
}

func tooLong(s string, max int) bool { return utf8.RuneCountInString(s) > max }

var (
	emailLocal  = regexp.MustCompile(`^[A-Za-z0-9_'+\-.]*[A-Za-z0-9_+-]$`)
	emailDomain = regexp.MustCompile(`^([A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$`)
)

// ValidEmail is the zod email regex (v3), split in two because RE2 has no
// lookahead: `(?!\.)(?!.*\.\.)` becomes the two checks below.
func ValidEmail(s string) bool {
	local, domain, ok := strings.Cut(s, "@")
	if !ok || strings.Contains(domain, "@") || strings.HasPrefix(s, ".") || strings.Contains(s, "..") {
		return false
	}
	return emailLocal.MatchString(local) && emailDomain.MatchString(domain)
}

// ErasureHash is the console's identifier hash for an email
// (apps/console/lib/db/crm-erasure-hash.ts): HMAC-SHA256 keyed by
// CRM_ERASURE_HASH_KEY over "email:" + trim(lower(email)), hex.
func ErasureHash(key, email string) string {
	m := hmac.New(sha256.New, []byte(key))
	m.Write([]byte("email:" + strings.ToLower(strings.TrimSpace(email))))
	return hex.EncodeToString(m.Sum(nil))
}
