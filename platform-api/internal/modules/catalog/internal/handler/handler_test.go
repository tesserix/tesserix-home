package handler_test

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/catalog"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/catalog/internal/handler"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/httpx"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/testdb"
)

// The fixtures are the console route tests' own
// (apps/console/app/api/v1/{plan,promo}-catalog/route.test.ts), loaded into a
// real database. The testdata files are what JSON.stringify produced for them
// in Node, including the promo revision hash — so a Go body that is not
// byte-identical, or hashes differently, fails here.

const (
	projectID = "386377618200461939"
	revision  = "0a0a0a0a-0000-4000-8000-000000000042"
)

type stubParser struct{ claims *auth.Claims }

func (s stubParser) Parse(context.Context, string) (*auth.Claims, error) {
	c := *s.claims
	return &c, nil
}

type result struct {
	status int
	body   string
	header http.Header
}

func handlerFor(pool *pgxpool.Pool, roles ...string) http.Handler {
	verifier := auth.NewVerifier(stubParser{&auth.Claims{
		Subject: "svc-1", Audience: []string{projectID}, Issuer: "https://auth.tesserix.app",
		ExpiresAt: time.Now().Add(time.Hour), Roles: roles,
	}}, projectID)
	mux := http.NewServeMux()
	httpx.RegisterModule(mux, verifier, "catalog", func(m *http.ServeMux) {
		catalog.Register(m, catalog.Config{Pool: pool, Verifier: verifier, Log: slog.New(slog.NewTextHandler(io.Discard, nil))})
	})
	return httpx.WithMiddleware(mux)
}

func call(h http.Handler, path string, headers ...string) result {
	req := httptest.NewRequest(http.MethodGet, path, nil)
	req.Header.Set("Authorization", "Bearer header.payload.signature")
	for i := 0; i+1 < len(headers); i += 2 {
		req.Header.Set(headers[i], headers[i+1])
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return result{rec.Code, rec.Body.String(), rec.Header()}
}

func serve(t *testing.T, roles ...string) (func(path string, headers ...string) result, *pgxpool.Pool) {
	t.Helper()
	pool := testdb.New(t)
	// The migrations seed the live catalog; the fixtures here are the
	// console tests' and must be the only rows.
	exec(t, pool, `TRUNCATE plan_catalog_revisions, plan_catalog_publications, promo_codes CASCADE`)
	h := handlerFor(pool, roles...)
	return func(path string, headers ...string) result { return call(h, path, headers...) }, pool
}

func exec(t *testing.T, pool *pgxpool.Pool, sql string, args ...any) {
	t.Helper()
	if _, err := pool.Exec(context.Background(), sql, args...); err != nil {
		t.Fatalf("%v\n%s", err, sql)
	}
}

func golden(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func publishPlanCatalog(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	exec(t, pool, `INSERT INTO plan_catalog_revisions (id, created_by) VALUES ($1, 'operator@tesserix.app')`, revision)
	exec(t, pool, `INSERT INTO plan_catalog_publications (mode, revision_id, published_at, published_by)
	               VALUES ('test', $1, '2026-08-20T00:00:00Z', 'operator@tesserix.app')`, revision)
	exec(t, pool, `INSERT INTO plan_catalog_prices (id, lookup_key, plan, period, tier, revision_id, source)
	               VALUES ('0b0b0b0b-0000-4000-8000-000000000001', 'mark8ly_starter_monthly_usd_v1', 'starter', 'monthly', 'developed', $1, 'mark8ly')`, revision)
	exec(t, pool, `INSERT INTO plan_catalog_amounts (price_id, currency, unit_amount_minor, tax_behavior)
	               VALUES ('0b0b0b0b-0000-4000-8000-000000000001', 'usd', 1900, 'unspecified')`)
}

func TestPlanCatalogIsByteForByteTheConsolesDocument(t *testing.T) {
	get, pool := serve(t, "read-plan-catalog")
	publishPlanCatalog(t, pool)

	got := get("/v1/plan-catalog?mode=test")

	if got.status != 200 {
		t.Fatalf("status %d: %s", got.status, got.body)
	}
	if want := golden(t, "plan-catalog-test.json"); got.body != want {
		t.Errorf("body\n got %s\nwant %s", got.body, want)
	}
	if got.header.Get("ETag") != `"`+revision+`"` || got.header.Get("Cache-Control") != "no-cache" {
		t.Errorf("headers: %v", got.header)
	}
	if got.header.Get("Content-Type") != "application/json" {
		t.Errorf("content type %q", got.header.Get("Content-Type"))
	}
}

func TestPlanCatalogNeverPublishedIs404NotAnEmpty200(t *testing.T) {
	get, pool := serve(t, "read-plan-catalog")
	publishPlanCatalog(t, pool)

	got := get("/v1/plan-catalog?mode=live")

	if got.status != 404 || got.body != `{"error":"not_published","message":"mode \"live\" has never been published"}` {
		t.Errorf("%d %s", got.status, got.body)
	}
}

func TestCatalogModeIsNeverDefaulted(t *testing.T) {
	get, _ := serve(t, "read-plan-catalog", "read-promo-catalog")
	for _, path := range []string{"/v1/plan-catalog", "/v1/plan-catalog?mode=sandbox", "/v1/promo-catalog", "/v1/promo-catalog?mode="} {
		got := get(path)
		if got.status != 400 || got.body != `{"error":"invalid_mode","message":"mode must be one of: test, live"}` {
			t.Errorf("%s = %d %s", path, got.status, got.body)
		}
	}
}

func TestPlanCatalogConditionalRequests(t *testing.T) {
	get, pool := serve(t, "read-plan-catalog")
	publishPlanCatalog(t, pool)
	etag := `"` + revision + `"`

	for _, match := range []string{etag, "W/" + etag, "*", `"stale", ` + etag} {
		got := get("/v1/plan-catalog?mode=test", "If-None-Match", match)
		if got.status != 304 || got.body != "" || got.header.Get("ETag") != etag || got.header.Get("Cache-Control") != "no-cache" {
			t.Errorf("If-None-Match %s = %d %q %v", match, got.status, got.body, got.header)
		}
	}
	if got := get("/v1/plan-catalog?mode=test", "If-None-Match", `"stale"`); got.status != 200 || got.body == "" {
		t.Errorf("stale tag = %d", got.status)
	}
}

func insertPromos(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	exec(t, pool, `INSERT INTO promo_codes (id, source, code, trial_extension_days, valid_from, created_by, created_at)
	               VALUES ('11111111-1111-1111-1111-111111111111', 'mark8ly', 'EXTRA30', 30, '2026-01-01Z', 'operator@tesserix.app', '2026-01-01Z')`)
	exec(t, pool, `INSERT INTO promo_codes (id, source, code, trial_extension_days, discount_percent_off, discount_duration,
	                 discount_duration_in_months, valid_from, valid_until, max_redemptions, created_by, created_at)
	               VALUES ('22222222-2222-2222-2222-222222222222', 'mark8ly', 'LAUNCH50', 14, 50, 'repeating', 3,
	                 '2026-02-01Z', '2026-12-31Z', 100, 'operator@tesserix.app', '2026-02-01Z')`)
	exec(t, pool, `INSERT INTO promo_codes (id, source, code, discount_amount_off, discount_currency, discount_duration,
	                 valid_from, created_by, created_at)
	               VALUES ('33333333-3333-3333-3333-333333333333', 'mark8ly', 'FIVER', 500, 'usd', 'once',
	                 '2026-03-01Z', 'operator@tesserix.app', '2026-03-01Z')`)
	exec(t, pool, `INSERT INTO promo_code_stripe_coupons (promo_code_id, mode, stripe_coupon_id, created_by)
	               VALUES ('22222222-2222-2222-2222-222222222222', 'test', 'co_test_launch50', 'operator@tesserix.app')`)
}

func TestPromoCatalogIsByteForByteTheConsolesDocumentAndRevision(t *testing.T) {
	get, pool := serve(t, "read-promo-catalog")
	insertPromos(t, pool)

	got := get("/v1/promo-catalog?mode=test")

	want := golden(t, "promo-catalog-test.json")
	if got.status != 200 || got.body != want {
		t.Fatalf("%d\n got %s\nwant %s", got.status, got.body, want)
	}
	// The hash was computed by Node over the console's JSON.stringify, so an
	// equal ETag means mark8ly's cached revision survives the cutover.
	rev := want[strings.Index(want, `"revision_id":"`)+15:][:64]
	if got.header.Get("ETag") != `"`+rev+`"` {
		t.Errorf("etag %s, want %s", got.header.Get("ETag"), rev)
	}
}

func TestPromoCatalogCouponIsPerModeAndOmittedWhenNotMinted(t *testing.T) {
	get, pool := serve(t, "read-promo-catalog")
	insertPromos(t, pool)

	live := get("/v1/promo-catalog?mode=live")

	if live.status != 200 || strings.Contains(live.body, "stripe_coupon_id") || strings.Contains(live.body, "co_test_launch50") {
		t.Errorf("live carries a test coupon: %s", live.body)
	}
}

func TestPromoCatalogScopeServedAsStored(t *testing.T) {
	get, pool := serve(t, "read-promo-catalog")
	exec(t, pool, `INSERT INTO promo_codes (source, code, trial_extension_days, discount_percent_off, discount_duration,
	                 discount_duration_in_months, valid_from, valid_until, max_redemptions, allowed_plans, annual_only, created_by)
	               VALUES ('mark8ly', 'PROYEAR', 14, 50, 'repeating', 3, '2026-02-01Z', '2026-12-31Z', 100, '{pro}', true, 'op')`)
	exec(t, pool, `INSERT INTO promo_code_stripe_coupons (promo_code_id, mode, stripe_coupon_id, created_by)
	               SELECT id, 'test', 'co_test_launch50', 'op' FROM promo_codes`)

	got := get("/v1/promo-catalog?mode=test")

	if want := golden(t, "promo-catalog-scoped.json"); got.body != want {
		t.Errorf("\n got %s\nwant %s", got.body, want)
	}
}

func TestEmptyPromoCatalogIs200WithEmptyCodesNot404(t *testing.T) {
	get, _ := serve(t, "read-promo-catalog")

	got := get("/v1/promo-catalog?mode=live")

	if got.status != 200 || got.body != golden(t, "promo-catalog-empty-live.json") {
		t.Errorf("%d %s", got.status, got.body)
	}
}

func TestPromoCatalogServesActiveDefinitionsOnly(t *testing.T) {
	get, pool := serve(t, "read-promo-catalog")
	insertPromos(t, pool)
	exec(t, pool, `UPDATE promo_codes SET is_active = false WHERE code = 'FIVER'`)

	got := get("/v1/promo-catalog?mode=test")

	if strings.Contains(got.body, "FIVER") || !strings.Contains(got.body, "LAUNCH50") {
		t.Errorf("%s", got.body)
	}
}

func TestPromoCatalogConditionalRequest(t *testing.T) {
	get, pool := serve(t, "read-promo-catalog")
	insertPromos(t, pool)
	etag := get("/v1/promo-catalog?mode=test").header.Get("ETag")

	if got := get("/v1/promo-catalog?mode=test", "If-None-Match", etag); got.status != 304 || got.body != "" {
		t.Errorf("%d %q", got.status, got.body)
	}
	exec(t, pool, `UPDATE promo_codes SET annual_only = true WHERE code = 'FIVER'`)
	if got := get("/v1/promo-catalog?mode=test", "If-None-Match", etag); got.status != 200 {
		t.Errorf("a changed definition must move the revision, got %d", got.status)
	}
}

func TestACorruptPromoRowIs500WithNoDriverTextAndNoPartialBody(t *testing.T) {
	get, pool := serve(t, "read-promo-catalog")
	insertPromos(t, pool)
	exec(t, pool, `ALTER TABLE promo_codes DROP CONSTRAINT promo_codes_allowed_plans_is_not_empty`)
	exec(t, pool, `UPDATE promo_codes SET allowed_plans = '{}' WHERE code = 'FIVER'`)

	got := get("/v1/promo-catalog?mode=test")

	if got.status != 500 || got.body != `{"error":"unavailable"}` {
		t.Errorf("%d %s", got.status, got.body)
	}
}

func TestEveryRouteRefusesWithoutItsCapabilityAndAnswersWithIt(t *testing.T) {
	pool := testdb.New(t)
	exec(t, pool, `TRUNCATE plan_catalog_revisions, plan_catalog_publications, promo_codes CASCADE`)
	for _, route := range handler.RouteTable {
		path := route.Pattern + "?mode=live"
		sibling := "read-promo-catalog"
		if route.Capability == auth.CapReadPromoCatalog {
			sibling = "read-plan-catalog"
		}
		// The sibling capability must not stand in, nor `read` alone.
		for _, roles := range [][]string{{"read"}, {sibling}} {
			if got := call(handlerFor(pool, roles...), path); got.status != 403 {
				t.Errorf("%s with %v = %d, want 403", route.Pattern, roles, got.status)
			}
		}
		// 404 for the plan catalog (live never published), 200 for the promo
		// catalog: both prove the route exists and the gate admitted it.
		if got := call(handlerFor(pool, string(route.Capability)), path); got.status != 404 && got.status != 200 {
			t.Errorf("%s with %s = %d, want it served", route.Pattern, route.Capability, got.status)
		}
	}
}

func TestUnauthenticatedWithABadModeIs401Not400(t *testing.T) {
	pool := testdb.New(t)
	rec := httptest.NewRecorder()
	handlerFor(pool).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/plan-catalog?mode=sandbox", nil))
	if rec.Code != 401 {
		t.Errorf("= %d, want 401", rec.Code)
	}
}
