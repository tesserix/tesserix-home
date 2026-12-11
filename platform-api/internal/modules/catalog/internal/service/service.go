// Package service builds the two catalog documents. The shapes, field order and
// revision hashing are the console routes' (apps/console/app/api/v1/*-catalog),
// which mark8ly's consolecatalog/consolepromo clients pin.
package service

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/catalog/internal/repository"
)

// Modes is STRIPE_MODES; an absent or unknown mode is never defaulted.
var Modes = []string{"test", "live"}

// ErrNotPublished: the mode has never been published. Not an empty catalog.
var ErrNotPublished = errors.New("mode has never been published")

// Service reads the catalogs.
type Service struct{ db repository.DB }

func New(db repository.DB) *Service { return &Service{db: db} }

// Doc is one answer: a 304 (NotModified) or a body to serialise.
type Doc struct {
	ETag        string // quoted
	NotModified bool
	Body        any
}

// iso is JavaScript's Date.toISOString.
func iso(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

// maxSafeInteger is Number.MAX_SAFE_INTEGER, which the console refuses to
// exceed rather than serve a silently rounded price.
const maxSafeInteger = 1<<53 - 1

type priceBody struct {
	LookupKey       string `json:"lookup_key"`
	Plan            string `json:"plan"`
	Period          string `json:"period"`
	Tier            string `json:"tier"`
	Currency        string `json:"currency"`
	UnitAmountMinor int64  `json:"unit_amount_minor"`
	TaxBehavior     string `json:"tax_behavior"`
}

type planBody struct {
	Mode        string      `json:"mode"`
	RevisionID  string      `json:"revision_id"`
	PublishedAt string      `json:"published_at"`
	Prices      []priceBody `json:"prices"`
}

// PlanCatalog serves the live revision of a mode.
func (s *Service) PlanCatalog(ctx context.Context, mode, ifNoneMatch string) (Doc, error) {
	pub, err := repository.LivePublication(ctx, s.db, mode)
	if err != nil {
		return Doc{}, err
	}
	if pub == nil {
		return Doc{}, ErrNotPublished
	}
	etag := `"` + pub.RevisionID + `"`
	if ifNoneMatchHits(ifNoneMatch, etag) {
		return Doc{ETag: etag, NotModified: true}, nil
	}
	rows, err := repository.PriceRows(ctx, s.db, mode, repository.Source)
	if err != nil {
		return Doc{}, err
	}
	body := planBody{Mode: mode, RevisionID: pub.RevisionID, PublishedAt: iso(pub.PublishedAt), Prices: []priceBody{}}
	for _, r := range rows {
		if r.UnitAmountMinor > maxSafeInteger {
			return Doc{}, fmt.Errorf("unit_amount_minor for %s/%s exceeds the safe integer range", r.LookupKey, r.Currency)
		}
		body.Prices = append(body.Prices, priceBody{r.LookupKey, r.Plan, r.Period, r.Tier, r.Currency, r.UnitAmountMinor, r.TaxBehavior})
	}
	return Doc{ETag: etag, Body: body}, nil
}

type percentDiscount struct {
	Kind             string  `json:"kind"`
	PercentOff       float64 `json:"percent_off"`
	Duration         string  `json:"duration"`
	DurationInMonths *int32  `json:"duration_in_months"`
	StripeCouponID   string  `json:"stripe_coupon_id,omitempty"`
}

type amountDiscount struct {
	Kind             string `json:"kind"`
	AmountOffMinor   int64  `json:"amount_off_minor"`
	Currency         string `json:"currency"`
	Duration         string `json:"duration"`
	DurationInMonths *int32 `json:"duration_in_months"`
	StripeCouponID   string `json:"stripe_coupon_id,omitempty"`
}

type promoCodeBody struct {
	Code               string   `json:"code"`
	TrialExtensionDays *int32   `json:"trial_extension_days"`
	Discount           any      `json:"discount"`
	ValidFrom          string   `json:"valid_from"`
	ValidUntil         *string  `json:"valid_until"`
	MaxRedemptions     *int32   `json:"max_redemptions"`
	AllowedPlans       []string `json:"allowed_plans"` // nil is null, the only spelling of "every plan"
	AnnualOnly         bool     `json:"annual_only"`
}

type promoBody struct {
	Source     string          `json:"source"`
	Mode       string          `json:"mode"`
	RevisionID string          `json:"revision_id"`
	Codes      []promoCodeBody `json:"codes"`
}

var promoPlans = []string{"starter", "studio", "pro"}

func toPromoBody(r repository.PromoRow, coupon string) (promoCodeBody, error) {
	b := promoCodeBody{
		Code: r.Code, TrialExtensionDays: r.TrialExtensionDays, ValidFrom: iso(r.ValidFrom),
		MaxRedemptions: r.MaxRedemptions, AllowedPlans: r.AllowedPlans, AnnualOnly: r.AnnualOnly,
	}
	if r.ValidUntil != nil {
		u := iso(*r.ValidUntil)
		b.ValidUntil = &u
	}
	// NULL is the only spelling of unscoped; an empty or unknown scope is a
	// corrupt row, refused rather than published.
	if r.AllowedPlans != nil && len(r.AllowedPlans) == 0 {
		return b, fmt.Errorf("promo code %s has an empty allowed_plans", r.ID)
	}
	for _, p := range r.AllowedPlans {
		if !slices.Contains(promoPlans, p) {
			return b, fmt.Errorf("promo code %s has an unknown plan in allowed_plans", r.ID)
		}
	}
	if r.Duration == nil {
		return b, nil
	}
	switch {
	case r.PercentOff != nil:
		b.Discount = percentDiscount{"percent_off", *r.PercentOff, *r.Duration, r.DurationInMonths, coupon}
	case r.AmountOffMinor != nil && r.Currency != nil:
		b.Discount = amountDiscount{"amount_off", *r.AmountOffMinor, *r.Currency, *r.Duration, r.DurationInMonths, coupon}
	default:
		return b, fmt.Errorf("promo code %s has discount terms with neither a percent-off nor an amount-off and currency", r.ID)
	}
	return b, nil
}

// marshal is JSON.stringify: compact, and with no HTML escaping, so the
// revision hash below matches the console's byte for byte.
// (Go also escapes U+2028/2029 where JSON.stringify does not; promo codes are ASCII.)
func marshal(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// PromoCatalog serves every active definition of the source. Its revision id
// is a content hash, since there is no publication step to take one from.
func (s *Service) PromoCatalog(ctx context.Context, mode, ifNoneMatch string) (Doc, error) {
	rows, err := repository.PromoCodes(ctx, s.db, repository.Source)
	if err != nil {
		return Doc{}, err
	}
	ids := make([]string, len(rows))
	for i, r := range rows {
		ids[i] = r.ID
	}
	coupons, err := repository.CouponIDs(ctx, s.db, mode, ids)
	if err != nil {
		return Doc{}, err
	}
	codes := make([]promoCodeBody, 0, len(rows))
	for _, r := range rows {
		b, err := toPromoBody(r, coupons[r.ID])
		if err != nil {
			return Doc{}, err
		}
		codes = append(codes, b)
	}
	slices.SortFunc(codes, func(a, b promoCodeBody) int { return strings.Compare(a.Code, b.Code) })

	hashInput, err := marshal(struct {
		Mode   string          `json:"mode"`
		Source string          `json:"source"`
		Codes  []promoCodeBody `json:"codes"`
	}{mode, repository.Source, codes})
	if err != nil {
		return Doc{}, err
	}
	sum := sha256.Sum256(hashInput)
	revision := hex.EncodeToString(sum[:])
	etag := `"` + revision + `"`
	if ifNoneMatchHits(ifNoneMatch, etag) {
		return Doc{ETag: etag, NotModified: true}, nil
	}
	return Doc{ETag: etag, Body: promoBody{repository.Source, mode, revision, codes}}, nil
}

// Marshal serialises a Doc body the way every console route does.
func Marshal(v any) ([]byte, error) { return marshal(v) }

func ifNoneMatchHits(header, etag string) bool {
	if header == "" {
		return false
	}
	for _, raw := range strings.Split(header, ",") {
		c := strings.TrimSpace(raw)
		if c == "*" || c == etag || strings.TrimPrefix(c, "W/") == etag {
			return true
		}
	}
	return false
}
