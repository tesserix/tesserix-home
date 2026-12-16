package handler_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/tenantusage"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/federation"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/httpx"
)

// The module runs behind its real router and verifier, with an httptest
// product standing in for mark8ly. Only the token's signature is faked.

const (
	subjectOperator = "zitadel-operator-1"
	projectID       = "386377618200461939"
	jwtShaped       = "header.payload.signature"
	productSlug     = "mark8ly"
	usagePath       = "/v1/tenant-usage"

	// mark8ly's GET /admin/usage, bare (no `data` envelope).
	usageBody = `{"generatedAt":"2026-12-16T09:00:00Z","month":"2026-11","tenants":[` +
		`{"tenantId":"t-1","slug":"acme","status":"active","orders":3,"gmv":{"INR":"1200.00"},` +
		`"emailsSent":9,"mediaBytes":1048576,"customDomains":1}]}`
)

type stubParser struct{ claims *auth.Claims }

func (s stubParser) Parse(context.Context, string) (*auth.Claims, error) {
	copied := *s.claims
	return &copied, nil
}

type api struct {
	handler http.Handler
	t       *testing.T
	calls   chan *http.Request
}

func product(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet && r.URL.Path == "/admin/usage" {
		_, _ = w.Write([]byte(usageBody))
		return
	}
	w.WriteHeader(http.StatusNotFound)
}

func refusing(status int, body string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}
}

func serve(t *testing.T) *api {
	t.Helper()
	return serveWith(t, http.HandlerFunc(product), []string{productSlug}, "billing")
}

func serveWith(t *testing.T, upstream http.Handler, slugs []string, roles ...string) *api {
	t.Helper()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	calls := make(chan *http.Request, 8)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls <- r.Clone(context.Background())
		upstream.ServeHTTP(w, r)
	}))
	t.Cleanup(srv.Close)

	fed := federation.NewClient(federation.NewRegistry([]federation.Product{
		{Slug: productSlug, Services: []federation.Service{{Name: productSlug, BaseURL: srv.URL, Endpoints: []string{"usage"}}}}}), srv.Client())

	mux := http.NewServeMux()
	verifier := auth.NewVerifier(stubParser{claims: &auth.Claims{
		Subject: subjectOperator, Audience: []string{projectID}, Issuer: "https://auth.tesserix.app",
		ExpiresAt: time.Now().Add(time.Hour), Roles: roles,
	}}, projectID)
	httpx.RegisterModule(mux, verifier, "tenantusage", func(m *http.ServeMux) {
		tenantusage.Register(m, tenantusage.Config{Fed: fed, Slugs: slugs, Verifier: verifier, Log: log})
	})
	return &api{handler: httpx.WithMiddleware(mux), t: t, calls: calls}
}

type response struct {
	status int
	body   map[string]any
	raw    string
}

func (a *api) get(path string) response {
	a.t.Helper()
	req := httptest.NewRequest(http.MethodGet, path, nil)
	req.Header.Set("Authorization", "Bearer "+jwtShaped)
	rec := httptest.NewRecorder()
	a.handler.ServeHTTP(rec, req)
	out := response{status: rec.Code, raw: rec.Body.String()}
	if err := json.Unmarshal(rec.Body.Bytes(), &out.body); err != nil {
		a.t.Fatalf("GET %s: response is not JSON: %v (%s)", path, err, out.raw)
	}
	return out
}

func (a *api) lastCall() (*http.Request, bool) {
	a.t.Helper()
	select {
	case c := <-a.calls:
		return c, true
	default:
		return nil, false
	}
}

func (a *api) noCall() {
	a.t.Helper()
	if c, called := a.lastCall(); called {
		a.t.Errorf("a refused request still reached the product: %s", c.URL)
	}
}

func errorCode(r response) string {
	e, _ := r.body["error"].(map[string]any)
	s, _ := e["code"].(string)
	return s
}

func TestUsageForwardsTheMonthAndNotTheSource(t *testing.T) {
	a := serve(t)
	got := a.get(usagePath + "?source=mark8ly&month=2026-11")
	if got.status != http.StatusOK {
		t.Fatalf("status = %d: %s", got.status, got.raw)
	}
	c, _ := a.lastCall()
	if c.URL.Path != "/admin/usage" || c.URL.Query().Encode() != (url.Values{"month": {"2026-11"}}).Encode() {
		t.Errorf("product call = %s", c.URL)
	}
	if c.Header.Get("X-Platform-Operator") != subjectOperator || c.Header.Get("X-Platform-Capability") != "billing" {
		t.Errorf("operator headers = %v", c.Header)
	}
	d, _ := got.body["data"].(map[string]any)
	tenants, _ := d["tenants"].([]any)
	if d["month"] != "2026-11" || d["generatedAt"] != "2026-12-16T09:00:00Z" || len(tenants) != 1 {
		t.Fatalf("data = %s", got.raw)
	}
	if row := tenants[0].(map[string]any); row["mediaBytes"] != float64(1048576) || row["status"] != "active" {
		t.Errorf("tenant row = %v", row)
	}
}

func TestUsageWithoutAMonthAsksForTheCurrentOne(t *testing.T) {
	a := serve(t)
	if got := a.get(usagePath + "?source=mark8ly"); got.status != http.StatusOK {
		t.Fatalf("status = %d: %s", got.status, got.raw)
	}
	if c, _ := a.lastCall(); c.URL.RawQuery != "" {
		t.Errorf("product query = %q, want none", c.URL.RawQuery)
	}
}

func TestUsageAcceptsAnEnvelopedAnswer(t *testing.T) {
	a := serveWith(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"data":` + usageBody + `}`))
	}), []string{productSlug}, "billing")
	got := a.get(usagePath + "?source=mark8ly&month=2026-11")
	if d, _ := got.body["data"].(map[string]any); got.status != http.StatusOK || d["month"] != "2026-11" {
		t.Fatalf("status = %d: %s", got.status, got.raw)
	}
}

func TestUsageRefusesBadRequestsBeforeTheProduct(t *testing.T) {
	for name, q := range map[string]string{
		"no source":      "?month=2026-11",
		"unknown source": "?source=other&month=2026-11",
		"unknown param":  "?source=mark8ly&month=2026-11&tenant=t-1",
		"bad month":      "?source=mark8ly&month=2026-1",
		"month words":    "?source=mark8ly&month=november",
		"month suffix":   "?source=mark8ly&month=2026-11-01",
	} {
		a := serve(t)
		if got := a.get(usagePath + q); got.status != http.StatusBadRequest {
			t.Errorf("%s: status = %d, want 400: %s", name, got.status, got.raw)
		}
		a.noCall()
	}
}

func TestUsageMapsTheProductsAnswers(t *testing.T) {
	for name, tc := range map[string]struct {
		upstream http.Handler
		want     int
	}{
		"invalid month":   {refusing(http.StatusBadRequest, `{"error":"invalid_month","message":"future"}`), http.StatusBadRequest},
		"not mounted":     {refusing(http.StatusNotFound, ``), http.StatusNotImplemented},
		"product failure": {refusing(http.StatusInternalServerError, `{"error":"internal_error"}`), http.StatusServiceUnavailable},
		"bare failure":    {refusing(http.StatusBadGateway, ``), http.StatusServiceUnavailable},
		"unreadable": {http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte(`{"month":"2026-11"}`))
		}), http.StatusServiceUnavailable},
	} {
		got := serveWith(t, tc.upstream, []string{productSlug}, "billing").get(usagePath + "?source=mark8ly&month=2026-11")
		if got.status != tc.want {
			t.Errorf("%s: status = %d, want %d: %s", name, got.status, tc.want, got.raw)
		}
	}
}

func TestNoProductDeclaringUsageIs501(t *testing.T) {
	a := serveWith(t, http.HandlerFunc(product), nil, "billing")
	got := a.get(usagePath + "?source=mark8ly&month=2026-11")
	if got.status != http.StatusNotImplemented {
		t.Fatalf("status = %d, want 501: %s", got.status, got.raw)
	}
	if errorCode(got) == "" {
		t.Errorf("no error code in %s", got.raw)
	}
	a.noCall()
}
