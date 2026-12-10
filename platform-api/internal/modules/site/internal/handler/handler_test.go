package handler_test

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/site"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/site/internal/handler"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/httpx"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/testdb"
)

// The module runs through its real router, verifier and a real, migrated
// database: the point of these tests is that the rows written are the rows the
// console CRM reads, and only the real schema can say so.

const projectID = "386377618200461939"

type stubParser struct{ claims *auth.Claims }

func (s stubParser) Parse(context.Context, string) (*auth.Claims, error) {
	c := *s.claims
	return &c, nil
}

type api struct {
	h    http.Handler
	pool *pgxpool.Pool
	t    *testing.T
}

type reply struct {
	status int
	body   string
	header http.Header
}

func serve(t *testing.T, roles ...string) *api { return serveKey(t, "", roles...) }

func serveKey(t *testing.T, erasureKey string, roles ...string) *api {
	t.Helper()
	pool := testdb.New(t)
	verifier := auth.NewVerifier(stubParser{&auth.Claims{
		Subject: "site-intake-lambda", Audience: []string{projectID}, Issuer: "https://auth.tesserix.app",
		ExpiresAt: time.Now().Add(time.Hour), Roles: roles,
	}}, projectID)
	mux := http.NewServeMux()
	httpx.RegisterModule(mux, verifier, "site", func(m *http.ServeMux) {
		site.Register(m, site.Config{Pool: pool, Verifier: verifier, Log: slog.New(slog.NewTextHandler(io.Discard, nil)), SiteOrigin: "https://tesserix.app", ErasureHashKey: erasureKey})
	})
	return &api{httpx.WithMiddleware(mux), pool, t}
}

func (a *api) do(method, path, body string, headers ...string) reply {
	a.t.Helper()
	var r io.Reader
	if body != "" {
		r = strings.NewReader(body)
	}
	req := httptest.NewRequest(method, path, r)
	req.Header.Set("Authorization", "Bearer header.payload.signature")
	for i := 0; i+1 < len(headers); i += 2 {
		req.Header.Set(headers[i], headers[i+1])
	}
	rec := httptest.NewRecorder()
	a.h.ServeHTTP(rec, req)
	return reply{rec.Code, rec.Body.String(), rec.Header()}
}

// data is the envelope's payload; the timestamp and request id differ per call.
func data(r reply) string {
	i := strings.Index(r.body, `"data":`)
	j := strings.Index(r.body, `,"timestamp"`)
	if i < 0 || j < i {
		return r.body
	}
	return r.body[i:j]
}

func (a *api) count(sql string, args ...any) int {
	a.t.Helper()
	var n int
	if err := a.pool.QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		a.t.Fatalf("%v: %s", err, sql)
	}
	return n
}

func (a *api) contact(body string, headers ...string) reply {
	return a.do(http.MethodPost, "/v1/site/contact", body, headers...)
}

const ava = `{"firstName":"Ava","lastName":"Stone","email":" Ava@Example.COM ","company":"Stone & Co","interest":"mark8ly","message":"Do you ship to Ghana?"}`

func TestContactWritesWhatTheConsoleCRMWrites(t *testing.T) {
	a := serve(t, "site-intake")

	got := a.contact(ava)

	if got.status != 201 || !strings.Contains(got.body, `"recorded":true`) || !strings.Contains(got.body, `"duplicate":false`) {
		t.Fatalf("%d %s", got.status, got.body)
	}
	ctx := context.Background()
	var orgName string
	var orgs int
	if err := a.pool.QueryRow(ctx, `SELECT name, count(*) OVER () FROM crm_organisations`).Scan(&orgName, &orgs); err != nil || orgs != 1 || orgName != "Stone & Co" {
		t.Fatalf("organisation %q (%d): %v", orgName, orgs, err)
	}
	var name, email, source, basis string
	var primary, sourced bool
	if err := a.pool.QueryRow(ctx, `SELECT name, email, source, lawful_basis, is_primary, sourced_at IS NOT NULL FROM crm_contacts`).
		Scan(&name, &email, &source, &basis, &primary, &sourced); err != nil {
		t.Fatal(err)
	}
	if name != "Ava Stone" || email != "ava@example.com" || source != "website-contact" || basis != "consent" || !primary || !sourced {
		t.Errorf("contact: %q %q %q %q primary=%v sourced=%v", name, email, source, basis, primary, sourced)
	}
	var stage, oppSource string
	var due bool
	if err := a.pool.QueryRow(ctx, `SELECT stage::text, source, next_action_at <= now() FROM crm_opportunities`).Scan(&stage, &oppSource, &due); err != nil {
		t.Fatal(err)
	}
	if stage != "new" || oppSource != "website-contact" || !due {
		t.Errorf("opportunity: stage %s source %s due-now %v", stage, oppSource, due)
	}
	var kind, actor, body string
	if err := a.pool.QueryRow(ctx, `SELECT kind::text, actor, body FROM crm_activities`).Scan(&kind, &actor, &body); err != nil {
		t.Fatal(err)
	}
	if kind != "note" || actor != "website-contact" || body != "[website-contact · mark8ly] Do you ship to Ghana?" {
		t.Errorf("activity: %s %s %q", kind, actor, body)
	}
	if n := a.count(`SELECT count(*) FROM console_audit_log WHERE action = 'site.contact' AND actor = 'site-intake-lambda'`); n != 1 {
		t.Errorf("audit rows = %d", n)
	}
}

func TestContactWithNoCompanyNamesTheOrganisationAfterThePerson(t *testing.T) {
	a := serve(t, "site-intake")

	a.contact(`{"firstName":"Ava","email":"a@b.co","message":"hi"}`)

	if n := a.count(`SELECT count(*) FROM crm_organisations WHERE name = 'Ava'`); n != 1 {
		t.Errorf("organisation not named after the person")
	}
}

func TestTheSameMessageWithin24HoursIsOneOrganisationAndOneNote(t *testing.T) {
	a := serve(t, "site-intake")
	a.contact(ava)

	got := a.contact(strings.ReplaceAll(ava, "Ava@Example.COM", "ava@example.com"))

	if got.status != 200 || !strings.Contains(got.body, `"duplicate":true`) {
		t.Errorf("%d %s", got.status, got.body)
	}
	if o, c, n := a.count(`SELECT count(*) FROM crm_organisations`), a.count(`SELECT count(*) FROM crm_contacts`), a.count(`SELECT count(*) FROM crm_activities`); o != 1 || c != 1 || n != 1 {
		t.Errorf("orgs %d contacts %d activities %d, want 1 each", o, c, n)
	}
}

func TestTheSameMessageAfter24HoursIsANewNoteOnTheSameOrganisation(t *testing.T) {
	a := serve(t, "site-intake")
	a.contact(ava)
	if _, err := a.pool.Exec(context.Background(), `UPDATE crm_activities SET occurred_at = now() - interval '25 hours'`); err != nil {
		t.Fatal(err)
	}

	got := a.contact(ava)

	if got.status != 201 || a.count(`SELECT count(*) FROM crm_organisations`) != 1 || a.count(`SELECT count(*) FROM crm_activities`) != 2 {
		t.Errorf("%d %s", got.status, got.body)
	}
}

func TestAnotherMessageFromTheSameAddressReachesTheExistingOrganisationAndIsDueNow(t *testing.T) {
	a := serve(t, "site-intake")
	a.contact(ava)
	if _, err := a.pool.Exec(context.Background(), `UPDATE crm_opportunities SET next_action_at = now() + interval '7 days', next_action_note = 'operator note'`); err != nil {
		t.Fatal(err)
	}

	got := a.contact(strings.ReplaceAll(ava, "Do you ship to Ghana?", "And to Kenya?"))

	if got.status != 201 || a.count(`SELECT count(*) FROM crm_organisations`) != 1 || a.count(`SELECT count(*) FROM crm_opportunities`) != 1 || a.count(`SELECT count(*) FROM crm_activities`) != 2 {
		t.Fatalf("%d %s", got.status, got.body)
	}
	if a.count(`SELECT count(*) FROM crm_opportunities WHERE next_action_at <= now()`) != 1 {
		t.Errorf("a fresh message must put the follow-up back to due now")
	}
	if a.count(`SELECT count(*) FROM crm_opportunities WHERE next_action_note = 'operator note'`) != 1 {
		t.Errorf("an operator's own follow-up note was overwritten")
	}
}

func TestAWonCustomerWritingInGetsAFreshOpenOpportunity(t *testing.T) {
	a := serve(t, "site-intake")
	a.contact(ava)
	if _, err := a.pool.Exec(context.Background(), `UPDATE crm_opportunities SET stage = 'won', product = 'mark8ly', closed_at = now()`); err != nil {
		t.Fatal(err)
	}

	a.contact(strings.ReplaceAll(ava, "Do you ship to Ghana?", "Another question"))

	if a.count(`SELECT count(*) FROM crm_opportunities WHERE stage = 'new' AND next_action_at <= now()`) != 1 {
		t.Errorf("no open follow-up was created for a won customer")
	}
}

func TestContactReplaysAnIdempotencyKeyedRequest(t *testing.T) {
	a := serve(t, "site-intake")

	first := a.contact(ava, "Idempotency-Key", "k-1")
	second := a.contact(ava, "Idempotency-Key", "k-1")

	if first.status != 201 || second.status != 201 || data(first) != data(second) {
		t.Errorf("%d %s vs %d %s", first.status, first.body, second.status, second.body)
	}
	if a.count(`SELECT count(*) FROM crm_activities`) != 1 {
		t.Errorf("a replay wrote again")
	}
	if got := a.contact(strings.ReplaceAll(ava, "Ghana", "Peru"), "Idempotency-Key", "k-1"); got.status != 409 {
		t.Errorf("a reused key with another body = %d, want 409", got.status)
	}
}

func TestContactValidation(t *testing.T) {
	a := serve(t, "site-intake")
	long := strings.Repeat("x", 10001)
	for name, body := range map[string]string{
		"not json":            `nope`,
		"empty body":          ``,
		"no first name":       `{"firstName":"  ","email":"a@b.co","message":"hi"}`,
		"first name too long": `{"firstName":"` + strings.Repeat("x", 101) + `","email":"a@b.co","message":"hi"}`,
		"no email":            `{"firstName":"A","message":"hi"}`,
		"bad email":           `{"firstName":"A","email":"not-an-email","message":"hi"}`,
		"email no tld":        `{"firstName":"A","email":"a@b","message":"hi"}`,
		"email double dot":    `{"firstName":"A","email":"a..b@c.co","message":"hi"}`,
		"no message":          `{"firstName":"A","email":"a@b.co","message":"   "}`,
		"oversized message":   `{"firstName":"A","email":"a@b.co","message":"` + long + `"}`,
		"company too long":    `{"firstName":"A","email":"a@b.co","company":"` + strings.Repeat("x", 201) + `","message":"hi"}`,
		"interest too long":   `{"firstName":"A","email":"a@b.co","interest":"` + strings.Repeat("x", 101) + `","message":"hi"}`,
		"last name too long":  `{"firstName":"A","lastName":"` + strings.Repeat("x", 101) + `","email":"a@b.co","message":"hi"}`,
	} {
		got := a.contact(body)
		if got.status != 400 {
			t.Errorf("%s = %d %s, want 400", name, got.status, got.body)
		}
	}
	// Exactly at the limits is accepted.
	ok := `{"firstName":"` + strings.Repeat("x", 100) + `","email":"a@b.co","message":"` + strings.Repeat("m", 10000) + `"}`
	if got := a.contact(ok); got.status != 201 {
		t.Errorf("at the limits = %d %s", got.status, got.body)
	}
	if n := a.count(`SELECT count(*) FROM crm_organisations`); n != 1 {
		t.Errorf("refused requests wrote rows: %d organisations", n)
	}
}

const subscribe = `{"productSlug":"kora","email":" Bo@Example.com ","name":"Bo"}`

func TestWaitlistSubscribeIsIdempotentAndUnsubscribeRoundTrips(t *testing.T) {
	a := serve(t, "site-intake")

	if got := a.do(http.MethodPost, "/v1/site/waitlist", subscribe); got.status != 200 || !strings.Contains(got.body, `"subscribed":true`) {
		t.Fatalf("%d %s", got.status, got.body)
	}
	if got := a.do(http.MethodPost, "/v1/site/waitlist", `{"productSlug":"kora","email":"bo@example.com","name":"Bo Two","source":"footer"}`); got.status != 200 {
		t.Fatalf("second signup %d %s", got.status, got.body)
	}
	var n int
	var email, name, source, token string
	if err := a.pool.QueryRow(context.Background(), `SELECT count(*) OVER (), email, name, source, unsubscribe_token::text FROM product_waitlist`).
		Scan(&n, &email, &name, &source, &token); err != nil {
		t.Fatal(err)
	}
	if n != 1 || email != "bo@example.com" || name != "Bo Two" || source != "product-page" {
		t.Errorf("row: n=%d %q %q %q (the first source stands; a repeat only refreshes the name)", n, email, name, source)
	}

	got := a.do(http.MethodGet, "/v1/site/waitlist/unsubscribe?token="+token, "")
	if got.status != 200 || !strings.Contains(got.body, "You're unsubscribed") || !strings.HasPrefix(got.header.Get("Content-Type"), "text/html") ||
		!strings.Contains(got.body, `href="https://tesserix.app/"`) {
		t.Fatalf("%d %s", got.status, got.body)
	}
	if a.count(`SELECT count(*) FROM product_waitlist WHERE unsubscribed_at IS NOT NULL`) != 1 {
		t.Errorf("not unsubscribed")
	}

	// Signing up again is the person asking to hear from us again.
	a.do(http.MethodPost, "/v1/site/waitlist", subscribe)
	if a.count(`SELECT count(*) FROM product_waitlist WHERE unsubscribed_at IS NULL`) != 1 {
		t.Errorf("a re-subscribe did not clear unsubscribed_at")
	}
}

func TestUnsubscribeRefusals(t *testing.T) {
	a := serve(t, "site-intake")
	for path, want := range map[string]int{
		"/v1/site/waitlist/unsubscribe":                                            400,
		"/v1/site/waitlist/unsubscribe?token=":                                     400,
		"/v1/site/waitlist/unsubscribe?token=00000000-0000-4000-8000-000000000000": 404,
		"/v1/site/waitlist/unsubscribe?token=not-a-uuid":                           404,
	} {
		got := a.do(http.MethodGet, path, "")
		if got.status != want || !strings.Contains(got.header.Get("Content-Type"), "text/html") {
			t.Errorf("%s = %d %s, want %d html", path, got.status, got.header.Get("Content-Type"), want)
		}
	}
}

func TestWaitlistValidation(t *testing.T) {
	a := serve(t, "site-intake")
	for name, body := range map[string]string{
		"not json":      `x`,
		"no slug":       `{"email":"a@b.co"}`,
		"slug too long": `{"productSlug":"` + strings.Repeat("a", 65) + `","email":"a@b.co"}`,
		"slug shape":    `{"productSlug":"Not A Slug","email":"a@b.co"}`,
		"bad email":     `{"productSlug":"kora","email":"nope"}`,
		"name too long": `{"productSlug":"kora","email":"a@b.co","name":"` + strings.Repeat("n", 121) + `"}`,
		"source long":   `{"productSlug":"kora","email":"a@b.co","source":"` + strings.Repeat("s", 61) + `"}`,
	} {
		if got := a.do(http.MethodPost, "/v1/site/waitlist", body); got.status != 400 {
			t.Errorf("%s = %d %s, want 400", name, got.status, got.body)
		}
	}
	if a.count(`SELECT count(*) FROM product_waitlist`) != 0 {
		t.Errorf("refused requests wrote rows")
	}
}

func TestEveryRouteRefusesWithoutSiteIntakeAndAnswersWithIt(t *testing.T) {
	cases := map[string]struct {
		path, body string
		want       int
	}{
		"POST /v1/site/contact":             {"/v1/site/contact", ava, 201},
		"POST /v1/site/waitlist":            {"/v1/site/waitlist", subscribe, 200},
		"GET /v1/site/waitlist/unsubscribe": {"/v1/site/waitlist/unsubscribe?token=00000000-0000-4000-8000-000000000000", "", 404},
	}
	for _, route := range handler.RouteTable {
		c, ok := cases[route.Method+" "+route.Pattern]
		if !ok {
			t.Fatalf("%s %s is registered with no capability case", route.Method, route.Pattern)
		}
		// `crm` is the operator surface and does not stand in for site-intake.
		for _, roles := range [][]string{{"read"}, {"read", "crm"}} {
			a := serve(t, roles...)
			if got := a.do(route.Method, c.path, c.body); got.status != 403 {
				t.Errorf("%s with %v = %d, want 403", route.Pattern, roles, got.status)
			}
			if a.count(`SELECT count(*) FROM crm_organisations`)+a.count(`SELECT count(*) FROM product_waitlist`)+a.count(`SELECT count(*) FROM console_audit_log WHERE action LIKE 'site.%'`) != 0 {
				t.Errorf("%s: a refused request left rows", route.Pattern)
			}
		}
		if got := serve(t, "site-intake").do(route.Method, c.path, c.body); got.status != c.want {
			t.Errorf("%s with site-intake = %d, want %d", route.Pattern, got.status, c.want)
		}
	}
}

// computed once with Node over the console's erasureHashes:
// createHmac("sha256","test-erasure-key").update("email:ava@example.com").digest("hex")
const avaHash = "55c9ab77661357b77c6f3672cb6c122c534b4f64ebae72ec5fe8aad8a28c9d39"

func TestNewContactRefusedWhenErasedAndNothingIsWritten(t *testing.T) {
	a := serveKey(t, "test-erasure-key", "site-intake")
	if _, err := a.pool.Exec(context.Background(), `INSERT INTO crm_erased_identifiers (identifier_hash) VALUES ($1)`, avaHash); err != nil {
		t.Fatal(err)
	}

	got := a.contact(ava) // " Ava@Example.COM " normalises to the erased address

	if got.status != 201 || !strings.Contains(got.body, `"duplicate":false`) {
		t.Errorf("the refusal must look like an acceptance: %d %s", got.status, got.body)
	}
	if a.count(`SELECT count(*) FROM crm_organisations`) != 0 || a.count(`SELECT count(*) FROM crm_activities`) != 0 {
		t.Errorf("an erased address was written")
	}
	if a.count(`SELECT count(*) FROM console_audit_log WHERE action = 'site.contact'`) != 1 {
		t.Errorf("no counts-only audit row")
	}
}

func TestNewContactRefusedWhenSuppressed(t *testing.T) {
	a := serve(t, "site-intake")
	if _, err := a.pool.Exec(context.Background(), `INSERT INTO crm_suppressions (email, reason, created_by) VALUES ('ava@example.com', 'asked', 'op')`); err != nil {
		t.Fatal(err)
	}

	got := a.contact(ava)

	if got.status != 201 || a.count(`SELECT count(*) FROM crm_organisations`) != 0 {
		t.Errorf("%d: a suppressed address must be refused silently", got.status)
	}
}

func TestErasureGuardFailsClosedWithoutAKeyOnlyOnceErasuresExist(t *testing.T) {
	a := serve(t, "site-intake")
	if got := a.contact(ava); got.status != 201 || a.count(`SELECT count(*) FROM crm_organisations`) != 1 {
		t.Fatalf("no key and no erasures must proceed: %d", got.status)
	}
	if _, err := a.pool.Exec(context.Background(), `INSERT INTO crm_erased_identifiers (identifier_hash) VALUES ($1)`, avaHash); err != nil {
		t.Fatal(err)
	}

	got := a.contact(`{"firstName":"Bo","email":"bo@example.com","message":"hi"}`)

	if got.status != 500 || a.count(`SELECT count(*) FROM crm_organisations`) != 1 {
		t.Errorf("no key with erasures recorded must fail closed: %d %s", got.status, got.body)
	}
}

func TestAKnownAddressMayNotFileMoreThanFiveMessagesADay(t *testing.T) {
	a := serve(t, "site-intake")
	for i := 0; i < 7; i++ {
		got := a.contact(strings.ReplaceAll(ava, "Do you ship to Ghana?", "message "+string(rune('a'+i))))
		if got.status != 201 {
			t.Fatalf("message %d = %d", i, got.status)
		}
	}
	// The first is the creation; beyond five notes in 24h the rest are dropped.
	if n := a.count(`SELECT count(*) FROM crm_activities`); n != 6 {
		t.Errorf("activities = %d, want 6", n)
	}
}

func TestContactBodyRefusesNullsAndTrailingData(t *testing.T) {
	a := serve(t, "site-intake")
	for name, body := range map[string]string{
		"null company": `{"firstName":"A","email":"a@b.co","company":null,"message":"hi"}`,
		"trailing":     `{"firstName":"A","email":"a@b.co","message":"hi"} {}`,
	} {
		if got := a.contact(body); got.status != 400 {
			t.Errorf("%s = %d, want 400", name, got.status)
		}
	}
}
