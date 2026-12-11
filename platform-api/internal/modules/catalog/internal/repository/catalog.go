// Package repository is the catalog module's SQL: the console's own queries
// (apps/console/lib/db/plan-catalog-repo.ts, promo-codes-repo.ts), ported.
package repository

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

// DB is the subset of the pool a read needs.
type DB interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// Source is the only catalog source today (SINGLE_SOURCE in the console).
// Always passed explicitly: a defaulted source would serve the wrong catalog
// the day a second one exists.
const Source = "mark8ly"

// Publication is the live revision of a mode.
type Publication struct {
	RevisionID  string
	PublishedAt time.Time
}

// LivePublication is nil when the mode has never been published.
func LivePublication(ctx context.Context, db DB, mode string) (*Publication, error) {
	rows, err := db.Query(ctx,
		`SELECT pub.revision_id::text, pub.published_at
		   FROM plan_catalog_publications pub
		  WHERE pub.mode = $1 AND pub.superseded_at IS NULL`, mode)
	if err != nil {
		return nil, fmt.Errorf("reading the live publication: %w", err)
	}
	defer rows.Close()
	if !rows.Next() {
		return nil, rows.Err()
	}
	var p Publication
	if err := rows.Scan(&p.RevisionID, &p.PublishedAt); err != nil {
		return nil, fmt.Errorf("reading the live publication: %w", err)
	}
	return &p, rows.Err()
}

// PriceRow is one price in one currency.
type PriceRow struct {
	LookupKey, Plan, Period, Tier, Currency, TaxBehavior string
	UnitAmountMinor                                      int64
}

// PriceRows reads the live revision's prices, in the console's order.
func PriceRows(ctx context.Context, db DB, mode, source string) ([]PriceRow, error) {
	rows, err := db.Query(ctx,
		`SELECT p.lookup_key, p.plan, p.period, p.tier,
		        a.currency, a.unit_amount_minor, a.tax_behavior
		   FROM plan_catalog_publications pub
		   JOIN plan_catalog_prices  p ON p.revision_id = pub.revision_id
		   JOIN plan_catalog_amounts a ON a.price_id = p.id
		  WHERE pub.mode = $1 AND pub.superseded_at IS NULL AND p.source = $2
		  ORDER BY p.lookup_key, a.currency`, mode, source)
	if err != nil {
		return nil, fmt.Errorf("reading the catalog prices: %w", err)
	}
	defer rows.Close()
	out := []PriceRow{}
	for rows.Next() {
		var r PriceRow
		if err := rows.Scan(&r.LookupKey, &r.Plan, &r.Period, &r.Tier,
			&r.Currency, &r.UnitAmountMinor, &r.TaxBehavior); err != nil {
			return nil, fmt.Errorf("reading the catalog prices: %w", err)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// PromoRow is an active promo code definition.
type PromoRow struct {
	ID                 string
	Code               string
	TrialExtensionDays *int32
	PercentOff         *float64
	AmountOffMinor     *int64
	Currency           *string
	Duration           *string
	DurationInMonths   *int32
	ValidFrom          time.Time
	ValidUntil         *time.Time
	MaxRedemptions     *int32
	AllowedPlans       []string
	AnnualOnly         bool
}

// PromoCodes lists the ACTIVE definitions of a source; the console serves
// deactivated ones to nobody.
func PromoCodes(ctx context.Context, db DB, source string) ([]PromoRow, error) {
	rows, err := db.Query(ctx,
		`SELECT id::text, code, trial_extension_days,
		        discount_percent_off::float8, discount_amount_off, discount_currency,
		        discount_duration, discount_duration_in_months,
		        valid_from, valid_until, max_redemptions, allowed_plans, annual_only
		   FROM promo_codes
		  WHERE is_active AND source = $1
		  ORDER BY created_at DESC, id DESC`, source)
	if err != nil {
		return nil, fmt.Errorf("reading the promo codes: %w", err)
	}
	defer rows.Close()
	out := []PromoRow{}
	for rows.Next() {
		var r PromoRow
		if err := rows.Scan(&r.ID, &r.Code, &r.TrialExtensionDays,
			&r.PercentOff, &r.AmountOffMinor, &r.Currency,
			&r.Duration, &r.DurationInMonths,
			&r.ValidFrom, &r.ValidUntil, &r.MaxRedemptions, &r.AllowedPlans, &r.AnnualOnly); err != nil {
			return nil, fmt.Errorf("reading the promo codes: %w", err)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// CouponIDs maps promo code id to the Stripe coupon minted for it in a mode.
func CouponIDs(ctx context.Context, db DB, mode string, ids []string) (map[string]string, error) {
	out := map[string]string{}
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := db.Query(ctx,
		`SELECT promo_code_id::text, stripe_coupon_id
		   FROM promo_code_stripe_coupons
		  WHERE mode = $1 AND promo_code_id = ANY($2::uuid[])`, mode, ids)
	if err != nil {
		return nil, fmt.Errorf("reading the stripe coupons: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var id, coupon string
		if err := rows.Scan(&id, &coupon); err != nil {
			return nil, fmt.Errorf("reading the stripe coupons: %w", err)
		}
		out[id] = coupon
	}
	return out, rows.Err()
}
