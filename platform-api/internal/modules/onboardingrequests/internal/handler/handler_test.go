package handler_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/onboardingrequests"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/onboardingrequests/internal/handler"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/federation"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/httpx"
)

const (
	projectID  = "386377618200461939"
	jwtShaped  = "header.payload.signature"
	slug       = "mark8ly"
	reqID      = "0b6f0c1e-7c2a-4f55-9d0e-1a2b3c4d5e6f"
	fileID     = "5d1a2b3c-4d5e-4f60-8a7b-9c0d1e2f3a4b"
	listBody   = `{"data":[{"id":"` + reqID + `","status":"requested"}],"pagination":{"page":1,"limit":25,"total":1}}`
	detailBody = `{"data":{"id":"` + reqID + `","status":"requested"}}`
	linkBody   = `{"data":{"url":"https://signed.example/x","expires_at":"2026-12-19T10:00:00Z"}}`
)

type stubParser struct{ claims *auth.Claims }

func (s stubParser) Parse(context.Context, string) (*auth.Claims, error) {
	c := *s.claims
	return &c, nil
}

type api struct {
	handler http.Handler
	t       *testing.T
	calls   chan *http.Request
}

func product(w http.ResponseWriter, r *http.Request) {
	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/admin/onboarding-requests":
		_, _ = w.Write([]byte(listBody))
	case r.Method == http.MethodGet && r.URL.Path == "/admin/onboarding-requests/ai-usage":
		_, _ = w.Write([]byte(`{"data":{"days":` + r.URL.Query().Get("days") + `,"runs":2,"usd":0.03}}`))
	case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/download"):
		_, _ = w.Write([]byte(linkBody))
	case r.Method == http.MethodGet:
		_, _ = w.Write([]byte(detailBody))
	case r.Method == http.MethodPost:
		_, _ = w.Write([]byte(`{"data":{"id":"` + reqID + `","status":"in_progress"}}`))
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

func refusing(status int, body string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}
}

func serve(t *testing.T, roles ...string) *api {
	return serveWith(t, http.HandlerFunc(product), []string{slug}, roles...)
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
		{Slug: slug, Services: []federation.Service{{Name: slug, BaseURL: srv.URL, Endpoints: []string{"onboarding-requests"}}}}}), srv.Client())
	dev := httptest.NewServer(http.HandlerFunc(product))
	t.Cleanup(dev.Close)
	devFed := federation.NewClient(federation.NewRegistry([]federation.Product{
		{Slug: slug, Services: []federation.Service{{Name: slug, BaseURL: dev.URL, Endpoints: []string{"onboarding-requests"}}}}}), dev.Client())
	mux := http.NewServeMux()
	verifier := auth.NewVerifier(stubParser{claims: &auth.Claims{
		Subject: "operator-1", Audience: []string{projectID}, Issuer: "https://auth.tesserix.app",
		ExpiresAt: time.Now().Add(time.Hour), Roles: roles,
	}}, projectID)
	httpx.RegisterModule(mux, verifier, "onboardingrequests", func(m *http.ServeMux) {
		onboardingrequests.Register(m, onboardingrequests.Config{Fed: fed, Development: devFed, Slugs: slugs, Verifier: verifier, Log: log})
	})
	return &api{handler: httpx.WithMiddleware(mux), t: t, calls: calls}
}

type response struct {
	status int
	body   map[string]any
	raw    string
}

func (a *api) do(method, path, body string, headers map[string]string) response {
	a.t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+jwtShaped)
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	a.handler.ServeHTTP(rec, req)
	out := response{status: rec.Code, raw: rec.Body.String()}
	_ = json.Unmarshal(rec.Body.Bytes(), &out.body)
	return out
}

func (a *api) get(path string) response { return a.do(http.MethodGet, path, "", nil) }

func (a *api) post(path, body, key string) response {
	h := map[string]string{}
	if key != "" {
		h["Idempotency-Key"] = key
	}
	return a.do(http.MethodPost, path, body, h)
}

func (a *api) called() bool {
	select {
	case <-a.calls:
		return true
	default:
		return false
	}
}

func TestEveryRouteNamesItsCapability(t *testing.T) {
	want := map[string]auth.Capability{
		"GET /v1/onboarding-requests":                              auth.CapSupport,
		"GET /v1/onboarding-requests/ai-usage":                     auth.CapSupport,
		"GET /v1/onboarding-requests/{id}":                         auth.CapSupport,
		"GET /v1/onboarding-requests/{id}/files/{fileId}/download": auth.CapRespond,
		"POST /v1/onboarding-requests/{id}/status":                 auth.CapRespond,
		"POST /v1/onboarding-requests/{id}/ai-runs":                auth.CapRespond,
	}
	for _, r := range handler.RouteTable {
		key := r.Method + " " + r.Pattern
		if c, ok := want[key]; !ok || c != r.Capability {
			t.Errorf("route %s has capability %q, test expects %q", key, r.Capability, c)
		}
	}
	if len(handler.RouteTable) != len(want) {
		t.Errorf("RouteTable has %d routes, test names %d", len(handler.RouteTable), len(want))
	}
}

func TestSupportReadsButCannotDownloadOrChangeStatus(t *testing.T) {
	a := serve(t, "support")
	if got := a.get("/v1/onboarding-requests?source=mark8ly"); got.status != http.StatusOK {
		t.Fatalf("list = %d: %s", got.status, got.raw)
	}
	a.called()
	if got := a.get("/v1/onboarding-requests/" + reqID + "/files/" + fileID + "/download?source=mark8ly"); got.status != http.StatusForbidden {
		t.Errorf("download with support only = %d, want 403", got.status)
	}
	if got := a.post("/v1/onboarding-requests/"+reqID+"/status?source=mark8ly", `{"status":"in_progress"}`, "k1"); got.status != http.StatusForbidden {
		t.Errorf("status with support only = %d, want 403", got.status)
	}
	if a.called() {
		t.Error("a refused request reached the product")
	}
}

func TestListPassesRowsAndPagination(t *testing.T) {
	a := serve(t, "support")
	got := a.get("/v1/onboarding-requests?source=mark8ly&status=requested&page=2")
	d, _ := got.body["data"].(map[string]any)
	if got.status != http.StatusOK || d["rows"] == nil || d["pagination"] == nil {
		t.Fatalf("status = %d: %s", got.status, got.raw)
	}
	c := <-a.calls
	if c.URL.Query().Get("status") != "requested" || c.URL.Query().Get("page") != "2" || c.URL.Query().Get("source") != "" {
		t.Errorf("product call = %s", c.URL)
	}
}

func TestDownloadIsNotCachedAndNeedsRespond(t *testing.T) {
	a := serve(t, "respond")
	req := httptest.NewRequest(http.MethodGet, "/v1/onboarding-requests/"+reqID+"/files/"+fileID+"/download?source=mark8ly", nil)
	req.Header.Set("Authorization", "Bearer "+jwtShaped)
	rec := httptest.NewRecorder()
	a.handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("status = %d cache = %q: %s", rec.Code, rec.Header().Get("Cache-Control"), rec.Body.String())
	}
}

func TestStatusNeedsKeyAndValidBody(t *testing.T) {
	a := serve(t, "respond")
	p := "/v1/onboarding-requests/" + reqID + "/status?source=mark8ly"
	if got := a.post(p, `{"status":"in_progress"}`, ""); got.status != http.StatusBadRequest {
		t.Errorf("no key = %d, want 400", got.status)
	}
	for _, refused := range []string{"draft", "completed", "changes_requested"} {
		if got := a.post(p, `{"status":"`+refused+`"}`, "k"); got.status != http.StatusBadRequest {
			t.Errorf("%s = %d, want 400: only the owner completes or asks for changes", refused, got.status)
		}
	}
	if a.called() {
		t.Error("invalid writes reached the product")
	}
	got := a.post(p, `{"status":"ready_for_review","staff_note":"done"}`, "k")
	if got.status != http.StatusOK {
		t.Fatalf("status = %d: %s", got.status, got.raw)
	}
	c := <-a.calls
	if c.Header.Get("Idempotency-Key") != "k" {
		t.Errorf("idempotency key not forwarded: %v", c.Header)
	}
}

func TestQueueFiltersByReviewStates(t *testing.T) {
	for _, st := range []string{"ready_for_review", "changes_requested", "completed"} {
		a := serve(t, "support")
		if got := a.get("/v1/onboarding-requests?source=mark8ly&status=" + st); got.status != http.StatusOK {
			t.Errorf("%s: status = %d: %s", st, got.status, got.raw)
		}
	}
}

func TestBadInputRefusedBeforeProduct(t *testing.T) {
	for name, path := range map[string]string{
		"no source":      "/v1/onboarding-requests",
		"unknown source": "/v1/onboarding-requests?source=other",
		"unknown param":  "/v1/onboarding-requests?source=mark8ly&tenant=t",
		"bad status":     "/v1/onboarding-requests?source=mark8ly&status=draft",
		"bad id":         "/v1/onboarding-requests/not-a-uuid?source=mark8ly",
	} {
		a := serve(t, "support")
		if got := a.get(path); got.status != http.StatusBadRequest {
			t.Errorf("%s: status = %d, want 400: %s", name, got.status, got.raw)
		}
		if a.called() {
			t.Errorf("%s reached the product", name)
		}
	}
}

func TestProductAnswersAreMapped(t *testing.T) {
	for name, tc := range map[string]struct {
		upstream http.Handler
		want     int
	}{
		"revoked":  {refusing(http.StatusForbidden, `{"error":"forbidden"}`), http.StatusForbidden},
		"missing":  {refusing(http.StatusNotFound, `{"error":"not_found"}`), http.StatusNotFound},
		"conflict": {refusing(http.StatusConflict, `{"error":"invalid_transition"}`), http.StatusConflict},
		"boom":     {refusing(http.StatusInternalServerError, `{"error":"internal_error"}`), http.StatusServiceUnavailable},
	} {
		a := serveWith(t, tc.upstream, []string{slug}, "respond")
		got := a.get("/v1/onboarding-requests/" + reqID + "/files/" + fileID + "/download?source=mark8ly")
		if got.status != tc.want {
			t.Errorf("%s: status = %d, want %d: %s", name, got.status, tc.want, got.raw)
		}
	}
}

func TestNoProductDeclaringTheEndpointIs501(t *testing.T) {
	a := serveWith(t, http.HandlerFunc(product), nil, "support")
	if got := a.get("/v1/onboarding-requests?source=mark8ly"); got.status != http.StatusNotImplemented {
		t.Errorf("status = %d, want 501", got.status)
	}
}

func TestDevelopmentRequiresPlatformAndNeverUsesProduction(t *testing.T) {
	const path = "/v1/development/onboarding-requests?source=mark8ly"
	for _, tc := range []struct {
		roles []string
		want  int
	}{
		{[]string{"support"}, 403}, {[]string{"platform"}, 403}, {[]string{"platform", "support"}, 200},
	} {
		a := serve(t, tc.roles...)
		if got := a.get(path); got.status != tc.want {
			t.Errorf("development %v got %d want %d", tc.roles, got.status, tc.want)
		}
		if len(a.calls) != 0 {
			t.Fatal("development reached production")
		}
	}
}

func TestDevelopmentDetailDownloadAndStatusAreIsolated(t *testing.T) {
	const base = "/v1/development/onboarding-requests/" + reqID
	a := serve(t, "support", "platform", "respond")
	for _, got := range []response{
		a.get(base + "?source=mark8ly"),
		a.get(base + "/files/" + fileID + "/download?source=mark8ly"),
		a.post(base+"/status?source=mark8ly", `{"status":"in_progress"}`, "k1"),
	} {
		if got.status != 200 {
			t.Errorf("development operation returned %d", got.status)
		}
	}
	if a.called() {
		t.Fatal("development operation reached production")
	}
	restricted := serve(t, "support", "platform")
	if restricted.get(base+"/files/"+fileID+"/download?source=mark8ly").status != 403 ||
		restricted.post(base+"/status?source=mark8ly", `{"status":"in_progress"}`, "k1").status != 403 {
		t.Fatal("development writes and downloads must require respond")
	}
}

func TestMissingProductListRouteIsUnavailable(t *testing.T) {
	a := serveWith(t, refusing(http.StatusNotFound, "404 page not found"), []string{slug}, "support")
	if got := a.get("/v1/onboarding-requests?source=mark8ly"); got.status != http.StatusNotImplemented {
		t.Fatalf("missing queue route: got %d, want 501", got.status)
	}
}

func TestAIUsagePassesDaysOnly(t *testing.T) {
	a := serve(t, "support")
	got := a.get("/v1/onboarding-requests/ai-usage?source=mark8ly&days=7")
	d, _ := got.body["data"].(map[string]any)
	if got.status != http.StatusOK || d["runs"] != float64(2) || d["days"] != float64(7) {
		t.Fatalf("status = %d: %s", got.status, got.raw)
	}
	if c := <-a.calls; c.URL.Path != "/admin/onboarding-requests/ai-usage" || c.URL.RawQuery != "days=7" {
		t.Errorf("product call = %s", c.URL)
	}
	for _, q := range []string{"days=0", "days=91", "days=x", "other=1"} {
		if got := a.get("/v1/onboarding-requests/ai-usage?source=mark8ly&" + q); got.status != http.StatusBadRequest {
			t.Errorf("%s = %d, want 400", q, got.status)
		}
	}
	if a.called() {
		t.Error("a refused request reached the product")
	}
}

// Giving a store more AI runs is a respond write: support cannot, and runs must be 1 to 10.
func TestAIRunsNeedsRespondKeyAndRange(t *testing.T) {
	p := "/v1/onboarding-requests/" + reqID + "/ai-runs?source=mark8ly"
	if got := serve(t, "support").post(p, `{"runs":3}`, "k"); got.status != http.StatusForbidden {
		t.Errorf("support = %d, want 403", got.status)
	}
	a := serve(t, "respond")
	if got := a.post(p, `{"runs":3}`, ""); got.status != http.StatusBadRequest {
		t.Errorf("no key = %d, want 400", got.status)
	}
	for _, bad := range []string{`{"runs":0}`, `{"runs":11}`, `{}`} {
		if got := a.post(p, bad, "k"); got.status != http.StatusBadRequest {
			t.Errorf("%s = %d, want 400", bad, got.status)
		}
	}
	if a.called() {
		t.Error("invalid writes reached the product")
	}
	if got := a.post(p, `{"runs":3,"note":"new season"}`, "k"); got.status != http.StatusOK {
		t.Fatalf("grant = %d: %s", got.status, got.raw)
	}
	c := <-a.calls
	if c.Method != http.MethodPost || c.URL.Path != "/admin/onboarding-requests/"+reqID+"/ai-runs" {
		t.Errorf("product call = %s %s", c.Method, c.URL.Path)
	}
}
