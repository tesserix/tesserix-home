package handler_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/delivery"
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
	jobID           = "0b6d1c52-7a43-4a53-9d6e-3f6b2c1e9a10"

	// The shapes mark8ly's contract names: an enveloped list with pagination.
	outboxListBody = `{"data":[{"id":"` + jobID + `","tenant_id":"t-1","aggregate":"order","aggregate_id":"o-1",` +
		`"event_type":"order.created","status":"failed","created_at":"2026-12-15T09:00:00Z","error":"boom"}],` +
		`"pagination":{"page":1,"limit":50,"total":1}}`
	emailListBody = `{"data":[{"id":"e-1","tenant_id":null,"store_id":null,"recipient":"ops@tesserix.app",` +
		`"kind":"order_receipt","status":"bounced","created_at":"2026-12-15T09:00:00Z"}],` +
		`"pagination":{"page":1,"limit":50,"total":1}}`
	requeueBody    = `{"id":"` + jobID + `","original_created_at":"2026-12-15T09:00:00Z"}`
	deadLetterBody = `{"id":"` + jobID + `","dead_lettered_at":"2026-12-15T10:00:00Z","reason":"bad payload"}`
	bulkBody       = `{"results":[{"id":"a","ok":true,"original_created_at":"2026-12-15T09:00:00Z"},{"id":"b","ok":false,"error":"already_published"}]}`
)

type stubParser struct{ claims *auth.Claims }

func (s stubParser) Parse(context.Context, string) (*auth.Claims, error) {
	copied := *s.claims
	return &copied, nil
}

func tokenFor(roles ...string) *auth.Claims {
	return &auth.Claims{
		Subject:   subjectOperator,
		Audience:  []string{projectID},
		Issuer:    "https://auth.tesserix.app",
		ExpiresAt: time.Now().Add(time.Hour),
		Roles:     roles,
	}
}

type call struct {
	method  string
	url     string
	body    string
	headers http.Header
}

type api struct {
	handler http.Handler
	t       *testing.T
	calls   chan call
}

func product(w http.ResponseWriter, r *http.Request) {
	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/admin/outbox":
		_, _ = w.Write([]byte(outboxListBody))
	case r.Method == http.MethodGet && r.URL.Path == "/admin/email-sends":
		_, _ = w.Write([]byte(emailListBody))
	case r.Method == http.MethodPost && r.URL.Path == "/admin/outbox/requeue":
		_, _ = w.Write([]byte(bulkBody))
	case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/requeue"):
		_, _ = w.Write([]byte(requeueBody))
	case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/dead-letter"):
		_, _ = w.Write([]byte(deadLetterBody))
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

func serve(t *testing.T) *api {
	t.Helper()
	return serveWith(t, http.HandlerFunc(product), []string{productSlug}, []string{productSlug}, "platform")
}

func serveWith(t *testing.T, upstream http.Handler, outbox, emails []string, roles ...string) *api {
	t.Helper()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))

	calls := make(chan call, 8)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		calls <- call{method: r.Method, url: r.URL.String(), body: string(body), headers: r.Header.Clone()}
		upstream.ServeHTTP(w, r)
	}))
	t.Cleanup(srv.Close)

	fed := federation.NewClient(federation.NewRegistry([]federation.Product{
		{Slug: productSlug, Services: []federation.Service{{Name: productSlug, BaseURL: srv.URL, Endpoints: []string{"outbox", "email-sends"}}}}}), srv.Client())

	mux := http.NewServeMux()
	verifier := auth.NewVerifier(stubParser{claims: tokenFor(roles...)}, projectID)
	httpx.RegisterModule(mux, verifier, "delivery", func(m *http.ServeMux) {
		delivery.Register(m, delivery.Config{
			Fed: fed, OutboxSlugs: outbox, EmailSendsSlugs: emails, Verifier: verifier, Log: log,
		})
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
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	req := httptest.NewRequest(method, path, reader)
	req.Header.Set("Authorization", "Bearer "+jwtShaped)
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	a.handler.ServeHTTP(rec, req)

	out := response{status: rec.Code, raw: rec.Body.String()}
	if err := json.Unmarshal(rec.Body.Bytes(), &out.body); err != nil {
		a.t.Fatalf("%s %s: response is not JSON: %v (%s)", method, path, err, out.raw)
	}
	return out
}

func (a *api) get(path string) response { a.t.Helper(); return a.do(http.MethodGet, path, "", nil) }

func (a *api) post(path, body string) response {
	a.t.Helper()
	return a.do(http.MethodPost, path, body, map[string]string{"Idempotency-Key": "k-1"})
}

func (a *api) lastCall() (call, bool) {
	a.t.Helper()
	var last call
	var seen bool
	for {
		select {
		case c := <-a.calls:
			last, seen = c, true
		default:
			return last, seen
		}
	}
}

func (a *api) noCall() {
	a.t.Helper()
	if c, called := a.lastCall(); called {
		a.t.Errorf("a refused request still reached the product: %s %s", c.method, c.url)
	}
}

func errorCode(r response) string {
	e, _ := r.body["error"].(map[string]any)
	s, _ := e["code"].(string)
	return s
}

func data(t *testing.T, r response) map[string]any {
	t.Helper()
	d, ok := r.body["data"].(map[string]any)
	if !ok {
		t.Fatalf("no data object in %s", r.raw)
	}
	return d
}

const (
	outboxPath  = "/v1/delivery/outbox"
	emailPath   = "/v1/delivery/email-sends"
	requeuePath = "/v1/delivery/outbox/" + jobID + "/requeue"
	givePath    = "/v1/delivery/outbox/" + jobID + "/dead-letter"
	bulkPath    = "/v1/delivery/outbox/requeue"
)

func TestOutboxListPassesTheFiltersThroughAndCapsTheLimit(t *testing.T) {
	a := serve(t)
	q := "?source=mark8ly&status=failed&event_type=order.created&tenant_id=t-1&older_than_minutes=15&since_hours=24&page=2&limit=500"
	got := a.get(outboxPath + q)
	if got.status != http.StatusOK {
		t.Fatalf("status = %d: %s", got.status, got.raw)
	}
	c, _ := a.lastCall()
	u, _ := url.Parse(c.url)
	if u.Path != "/admin/outbox" {
		t.Errorf("product path = %q", u.Path)
	}
	want := url.Values{"status": {"failed"}, "event_type": {"order.created"}, "tenant_id": {"t-1"},
		"older_than_minutes": {"15"}, "since_hours": {"24"}, "page": {"2"}, "limit": {"200"}}
	if u.Query().Encode() != want.Encode() {
		t.Errorf("product query = %s, want %s (limit 500 capped to 200, source never forwarded)", u.RawQuery, want.Encode())
	}
	d := data(t, got)
	if items, _ := d["items"].([]any); len(items) != 1 {
		t.Errorf("items = %v", d["items"])
	}
	if p, _ := d["pagination"].(map[string]any); p["total"] != float64(1) {
		t.Errorf("pagination = %v", d["pagination"])
	}
}

func TestOutboxListSignsTheOperatorFromTheSession(t *testing.T) {
	a := serve(t)
	a.get(outboxPath + "?source=mark8ly")
	c, _ := a.lastCall()
	if c.headers.Get("X-Platform-Operator") != subjectOperator || c.headers.Get("X-Platform-Capability") != "platform" {
		t.Errorf("operator headers = %v", c.headers)
	}
}

func TestEmailSendsListPassesTheFiltersThrough(t *testing.T) {
	a := serve(t)
	got := a.get(emailPath + "?source=mark8ly&status=bounced&kind=order_receipt&tenant_id=t-1&from=2026-12-01T00:00:00Z&to=2026-12-15T00:00:00Z&stuck_minutes=15&page=1&limit=50")
	if got.status != http.StatusOK {
		t.Fatalf("status = %d: %s", got.status, got.raw)
	}
	c, _ := a.lastCall()
	u, _ := url.Parse(c.url)
	if u.Path != "/admin/email-sends" || u.Query().Get("stuck_minutes") != "15" || u.Query().Get("limit") != "50" || u.Query().Has("source") {
		t.Errorf("product call = %s", c.url)
	}
	// The recipient is the point of the page, for those holding `platform`.
	if !strings.Contains(got.raw, "ops@tesserix.app") {
		t.Errorf("recipient missing from %s", got.raw)
	}
}

func TestRequeueForwardsToTheJobWithTheIdempotencyKeyAndNoBody(t *testing.T) {
	a := serve(t)
	got := a.post(requeuePath+"?source=mark8ly", "")
	if got.status != http.StatusOK {
		t.Fatalf("status = %d: %s", got.status, got.raw)
	}
	c, _ := a.lastCall()
	if c.method != http.MethodPost || c.url != "/admin/outbox/"+jobID+"/requeue" || c.headers.Get("Idempotency-Key") != "k-1" {
		t.Errorf("product call = %+v", c)
	}
	if data(t, got)["id"] != jobID {
		t.Errorf("data = %s", got.raw)
	}
}

func TestRequeueAcceptsAnEmptyObjectBody(t *testing.T) {
	a := serve(t)
	if got := a.post(requeuePath+"?source=mark8ly", "{}"); got.status != http.StatusOK {
		t.Fatalf("status = %d: %s", got.status, got.raw)
	}
}

func TestRequeueRefusesABodyWithAnything(t *testing.T) {
	a := serve(t)
	got := a.post(requeuePath+"?source=mark8ly", `{"force":true}`)
	if got.status != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400: %s", got.status, got.raw)
	}
	a.noCall()
}

func TestDeadLetterSendsTheTrimmedReason(t *testing.T) {
	a := serve(t)
	got := a.post(givePath+"?source=mark8ly", `{"reason":"  bad payload  "}`)
	if got.status != http.StatusOK {
		t.Fatalf("status = %d: %s", got.status, got.raw)
	}
	c, _ := a.lastCall()
	if c.url != "/admin/outbox/"+jobID+"/dead-letter" || c.body != `{"reason":"bad payload"}` {
		t.Errorf("product call = %+v", c)
	}
}

func TestDeadLetterRefusesABadReason(t *testing.T) {
	a := serve(t)
	for name, body := range map[string]string{
		"empty":      `{"reason":""}`,
		"blank":      `{"reason":"   "}`,
		"missing":    `{}`,
		"too long":   `{"reason":"` + strings.Repeat("x", 501) + `"}`,
		"no body":    ``,
		"unknown":    `{"reason":"x","notify":true}`,
		"not json":   `nope`,
		"wrong type": `{"reason":7}`,
	} {
		if got := a.post(givePath+"?source=mark8ly", body); got.status != http.StatusBadRequest {
			t.Errorf("%s: status = %d, want 400: %s", name, got.status, got.raw)
		}
	}
	// 500 exactly is allowed.
	if got := a.post(givePath+"?source=mark8ly", `{"reason":"`+strings.Repeat("x", 500)+`"}`); got.status != http.StatusOK {
		t.Errorf("500 chars: status = %d: %s", got.status, got.raw)
	}
}

func TestBulkRequeueReturnsPerRowResultsUntouched(t *testing.T) {
	a := serve(t)
	got := a.post(bulkPath+"?source=mark8ly", `{"ids":["a","b"]}`)
	if got.status != http.StatusOK {
		t.Fatalf("status = %d: %s", got.status, got.raw)
	}
	c, _ := a.lastCall()
	if c.url != "/admin/outbox/requeue" || c.body != `{"ids":["a","b"]}` {
		t.Errorf("product call = %+v", c)
	}
	results, _ := data(t, got)["results"].([]any)
	if len(results) != 2 || results[1].(map[string]any)["ok"] != false {
		t.Errorf("results = %v", results)
	}
}

func TestBulkRequeueRefusesBadIDLists(t *testing.T) {
	a := serve(t)
	many := make([]string, 101)
	for i := range many {
		many[i] = `"x"`
	}
	for name, body := range map[string]string{
		"none":      `{"ids":[]}`,
		"missing":   `{}`,
		"too many":  `{"ids":[` + strings.Join(many, ",") + `]}`,
		"empty id":  `{"ids":[""]}`,
		"unknown":   `{"ids":["a"],"all":true}`,
		"no body":   ``,
		"bad chars": `{"ids":["a/../b"]}`,
	} {
		if got := a.post(bulkPath+"?source=mark8ly", body); got.status != http.StatusBadRequest {
			t.Errorf("%s: status = %d, want 400: %s", name, got.status, got.raw)
		}
	}
	a.noCall()
	hundred := strings.Join(many[:100], ",")
	if got := a.post(bulkPath+"?source=mark8ly", `{"ids":[`+hundred+`]}`); got.status != http.StatusOK {
		t.Errorf("100 ids: status = %d: %s", got.status, got.raw)
	}
}

func TestAPathIdThatIsNotAnIdIsRefusedBeforeTheProductIsCalled(t *testing.T) {
	a := serve(t)
	for _, id := range []string{"..%2Ftenants", "a%20b", "x%2Fy"} {
		if got := a.post("/v1/delivery/outbox/"+id+"/requeue?source=mark8ly", ""); got.status != http.StatusBadRequest {
			t.Errorf("%s: status = %d, want 400: %s", id, got.status, got.raw)
		}
	}
	a.noCall()
}

func TestRefusalsHappenBeforeAnythingIsForwarded(t *testing.T) {
	a := serve(t)
	noKey := func(path, body string) response { return a.do(http.MethodPost, path, body, nil) }

	cases := map[string]response{
		"list: unknown param":    a.get(outboxPath + "?source=mark8ly&stauts=failed"),
		"list: missing source":   a.get(outboxPath),
		"list: unknown source":   a.get(outboxPath + "?source=kora"),
		"email: unknown param":   a.get(emailPath + "?source=mark8ly&tenant=t-1"),
		"email: missing source":  a.get(emailPath),
		"email: unknown source":  a.get(emailPath + "?source=kora"),
		"requeue: no key":        noKey(requeuePath+"?source=mark8ly", ""),
		"requeue: missing src":   a.post(requeuePath, ""),
		"requeue: unknown src":   a.post(requeuePath+"?source=kora", ""),
		"requeue: unknown param": a.post(requeuePath+"?source=mark8ly&force=1", ""),
		"dead: no key":           noKey(givePath+"?source=mark8ly", `{"reason":"x"}`),
		"bulk: no key":           noKey(bulkPath+"?source=mark8ly", `{"ids":["a"]}`),
	}
	for name, got := range cases {
		if got.status != http.StatusBadRequest {
			t.Errorf("%s: status = %d, want 400: %s", name, got.status, got.raw)
		}
	}
	a.noCall()
}

func TestUnknownParameterErrorNamesWhatItAccepts(t *testing.T) {
	a := serve(t)
	got := a.get(outboxPath + "?source=mark8ly&stauts=failed")
	if !strings.Contains(got.raw, "stauts") || !strings.Contains(got.raw, "older_than_minutes") {
		t.Errorf("body = %s", got.raw)
	}
}

func TestNoSlugsIs501AndNothingIsCalled(t *testing.T) {
	a := serveWith(t, http.HandlerFunc(product), nil, nil, "platform")
	for name, got := range map[string]response{
		"outbox":  a.get(outboxPath + "?source=mark8ly"),
		"emails":  a.get(emailPath + "?source=mark8ly"),
		"requeue": a.post(requeuePath+"?source=mark8ly", ""),
		"dead":    a.post(givePath+"?source=mark8ly", `{"reason":"x"}`),
		"bulk":    a.post(bulkPath+"?source=mark8ly", `{"ids":["a"]}`),
	} {
		if got.status != http.StatusNotImplemented {
			t.Errorf("%s: status = %d, want 501: %s", name, got.status, got.raw)
		}
	}
	a.noCall()
}

// The two endpoints are declared separately: a product can serve one.
func TestEachEndpointUsesItsOwnSlugList(t *testing.T) {
	a := serveWith(t, http.HandlerFunc(product), []string{productSlug}, nil, "platform")
	if got := a.get(outboxPath + "?source=mark8ly"); got.status != http.StatusOK {
		t.Errorf("outbox = %d: %s", got.status, got.raw)
	}
	if got := a.get(emailPath + "?source=mark8ly"); got.status != http.StatusNotImplemented {
		t.Errorf("email-sends = %d, want 501: %s", got.status, got.raw)
	}
}

func TestProductRefusalsMapToCalmStatuses(t *testing.T) {
	cases := []struct {
		name   string
		status int
		body   string
		want   int
		code   string
		inBody string
	}{
		{"not_found", 404, `{"error":"not_found"}`, http.StatusNotFound, "NOT_FOUND", "no such job"},
		{"already_published", 409, `{"error":"already_published"}`, http.StatusConflict, "CONFLICT", "already delivered"},
		{"invalid_id", 400, `{"error":"invalid_id"}`, http.StatusBadRequest, "BAD_REQUEST", ""},
		{"reason_required", 400, `{"error":"reason_required"}`, http.StatusBadRequest, "BAD_REQUEST", ""},
		{"invalid_request", 400, `{"error":"invalid_request"}`, http.StatusBadRequest, "BAD_REQUEST", ""},
		{"bare 404 means not mounted", 404, ``, http.StatusNotImplemented, "NOT_IMPLEMENTED", ""},
		{"bare 500", 500, `<html>`, http.StatusServiceUnavailable, "EXTERNAL_SERVICE_ERROR", ""},
		{"unknown code", 500, `{"error":"weird_thing"}`, http.StatusServiceUnavailable, "EXTERNAL_SERVICE_ERROR", "weird_thing"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			a := serveWith(t, refusing(tc.status, tc.body), []string{productSlug}, []string{productSlug}, "platform")
			for _, got := range []response{
				a.post(requeuePath+"?source=mark8ly", ""),
				a.get(outboxPath + "?source=mark8ly"),
			} {
				if got.status != tc.want || errorCode(got) != tc.code {
					t.Errorf("status = %d code = %q, want %d %q: %s", got.status, errorCode(got), tc.want, tc.code, got.raw)
				}
				if tc.inBody != "" && !strings.Contains(got.raw, tc.inBody) {
					t.Errorf("body lacks %q: %s", tc.inBody, got.raw)
				}
			}
		})
	}
}

func TestAnUnreachableProductIs503Unavailable(t *testing.T) {
	// A product that drops the connection is a transport failure.
	b := serveWith(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hj, _ := w.(http.Hijacker)
		conn, _, _ := hj.Hijack()
		_ = conn.Close()
	}), []string{productSlug}, []string{productSlug}, "platform")
	got := b.get(outboxPath + "?source=mark8ly")
	if got.status != http.StatusServiceUnavailable || errorCode(got) != "SERVICE_UNAVAILABLE" {
		t.Errorf("status = %d code = %q: %s", got.status, errorCode(got), got.raw)
	}
}
