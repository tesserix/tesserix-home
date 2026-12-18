package handler_test

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
)

// mark8ly's two purge routes, recording every call so a test can prove the
// destructive POST was never sent.
type fakePurge struct {
	mu            sync.Mutex
	previewStatus int
	previewBody   string
	purgeStatus   int
	purgeBody     string
	calls         []string
	sent          string
	capability    string
}

const (
	previewSuspended = `{"data":{"tenant_id":"t1","tenant_name":"Acme","status":"suspended","store_slugs":["acme"],"tables":[{"table":"orders","rows":12}],"total_rows":12}}`
	previewActive    = `{"data":{"tenant_id":"t1","tenant_name":"Acme","status":"active","store_slugs":["acme"],"tables":[],"total_rows":0}}`
	purgeDone        = `{"data":{"tenant_id":"t1","tenant_name":"Acme","store_ids":["s1"],"store_slugs":["acme"],"reason_code":"abandoned","tables":[{"table":"orders","rows":12}],"total_rows":12,"purged_at":"2026-12-16T10:00:00Z"}}`
	purgeBody        = `{"store_slugs":["acme"],"reason_code":"abandoned","reason":"never onboarded"}`
	purgePath        = "/v1/tenants/mark8ly:t1/purge"
	previewPath      = "/v1/tenants/mark8ly:t1/purge/preview"
)

func newFakePurge() *fakePurge {
	return &fakePurge{previewStatus: 200, previewBody: previewSuspended, purgeStatus: 200, purgeBody: purgeDone}
}

func (f *fakePurge) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, r.Method+" "+r.URL.Path)
	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/admin/tenants/t1/purge/preview":
		w.WriteHeader(f.previewStatus)
		_, _ = w.Write([]byte(f.previewBody))
	case r.Method == http.MethodPost && r.URL.Path == "/admin/tenants/t1/purge":
		raw, _ := io.ReadAll(r.Body)
		f.sent = string(raw)
		f.capability = r.Header.Get("X-Platform-Capability")
		w.WriteHeader(f.purgeStatus)
		_, _ = w.Write([]byte(f.purgeBody))
	default:
		http.NotFound(w, r)
	}
}

func (f *fakePurge) purged() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, c := range f.calls {
		if c == "POST /admin/tenants/t1/purge" {
			return true
		}
	}
	return false
}

func (f *fakePurge) called() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.calls)
}

func servePurge(t *testing.T, f *fakePurge, roles ...string) *api {
	t.Helper()
	if len(roles) == 0 {
		roles = []string{"platform", "hard-delete"}
	}
	return serveProduct(t, []string{productSlug}, f, roles...)
}

func (a *api) purge(body string) response {
	a.t.Helper()
	return a.do(http.MethodPost, purgePath, body, withKey("idem-1"))
}

func TestPurgePreviewReturnsTheProductsPreview(t *testing.T) {
	f := newFakePurge()
	data := servePurge(t, f).get(previewPath).data(t)
	if data["tenant_name"] != "Acme" || data["status"] != "suspended" || data["total_rows"] != float64(12) {
		t.Errorf("preview = %v", data)
	}
	if f.purged() {
		t.Fatal("a preview must never purge")
	}
}

func TestPurgeDeletesASuspendedStore(t *testing.T) {
	f := newFakePurge()
	got := servePurge(t, f).purge(purgeBody)
	data := got.data(t)
	if data["total_rows"] != float64(12) || data["tenant_name"] != "Acme" {
		t.Errorf("result = %v", data)
	}
	var sent map[string]any
	if err := json.Unmarshal([]byte(f.sent), &sent); err != nil {
		t.Fatalf("sent: %v (%s)", err, f.sent)
	}
	if sent["reason_code"] != "abandoned" || sent["reason"] != "never onboarded" {
		t.Errorf("sent = %v", sent)
	}
}

// mark8ly records the capability on its tenant.purged audit row. The route was
// authorised by hard-delete, so that is what it must say.
func TestPurgeAssertsHardDeleteToTheProduct(t *testing.T) {
	f := newFakePurge()
	servePurge(t, f).purge(purgeBody).data(t)
	if f.capability != "hard-delete" {
		t.Errorf("X-Platform-Capability = %q, want hard-delete", f.capability)
	}
}

// Review focus 1: a direct POST to this API cannot purge a tenant that is not
// suspended; the status is re-read from the product, never taken from the caller.
func TestPurgeOfATenantThatIsNotSuspendedIsFourOhNineAndSendsNothing(t *testing.T) {
	f := newFakePurge()
	f.previewBody = previewActive
	got := servePurge(t, f).purge(purgeBody)
	if got.status != http.StatusConflict {
		t.Fatalf("status = %d, want 409: %s", got.status, got.raw)
	}
	if !strings.Contains(got.raw, "only a suspended store can be deleted") {
		t.Errorf("message = %s", got.raw)
	}
	if f.purged() {
		t.Fatal("the purge was sent for an active tenant")
	}
}

// Review focus 2: platform alone is refused on both routes, before the product
// is asked anything; so is hard-delete without the surface.
func TestPurgeRoutesRequirePlatformAndHardDelete(t *testing.T) {
	for _, roles := range [][]string{{"platform"}, {"hard-delete"}, {"support"}} {
		f := newFakePurge()
		a := servePurge(t, f, roles...)
		if got := a.get(previewPath); got.status != http.StatusForbidden {
			t.Errorf("preview with %v = %d, want 403", roles, got.status)
		}
		if got := a.purge(purgeBody); got.status != http.StatusForbidden {
			t.Errorf("purge with %v = %d, want 403", roles, got.status)
		}
		if f.called() != 0 {
			t.Errorf("with %v the product was called: %v", roles, f.calls)
		}
	}
}

func TestPurgeRefusesABadRequestWithoutCallingTheProduct(t *testing.T) {
	long := strings.Repeat("é", 501)
	cases := map[string]string{
		"malformed":            `{not json`,
		"unknown field":        `{"store_slugs":["acme"],"reason_code":"abandoned","force":true}`,
		"store_slugs absent":   `{"reason_code":"abandoned"}`,
		"store_slugs null":     `{"store_slugs":null,"reason_code":"abandoned"}`,
		"reason_code absent":   `{"store_slugs":["acme"]}`,
		"reason_code unknown":  `{"store_slugs":["acme"],"reason_code":"because"}`,
		"reason over 500":      `{"store_slugs":["acme"],"reason_code":"abandoned","reason":"` + long + `"}`,
		"two documents":        `{"store_slugs":["acme"],"reason_code":"abandoned"}{"store_slugs":[]}`,
		"reason_code wrong ty": `{"store_slugs":["acme"],"reason_code":1}`,
	}
	for name, body := range cases {
		f := newFakePurge()
		got := servePurge(t, f).purge(body)
		if got.status != http.StatusBadRequest {
			t.Errorf("%s: status = %d, want 400: %s", name, got.status, got.raw)
		}
		if f.called() != 0 {
			t.Errorf("%s: the product was called: %v", name, f.calls)
		}
	}
}

func TestPurgeAcceptsEachDeclaredReasonCodeAndAnEmptyStoreList(t *testing.T) {
	for _, code := range []string{"merchant_request", "erasure_request", "fraud", "abandoned", "legal", "operator_error"} {
		f := newFakePurge()
		got := servePurge(t, f).purge(`{"store_slugs":[],"reason_code":"` + code + `"}`)
		if got.status != http.StatusOK {
			t.Errorf("%s: status = %d, want 200: %s", code, got.status, got.raw)
		}
		if !strings.Contains(f.sent, `"store_slugs":[]`) {
			t.Errorf("%s: sent %s, want store_slugs []", code, f.sent)
		}
	}
}

// Exactly 500 characters is allowed; the limit counts characters, not bytes.
func TestPurgeAcceptsAReasonOfExactlyFiveHundredCharacters(t *testing.T) {
	f := newFakePurge()
	got := servePurge(t, f).purge(`{"store_slugs":["acme"],"reason_code":"abandoned","reason":"` + strings.Repeat("é", 500) + `"}`)
	if got.status != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", got.status, got.raw)
	}
}

func TestPurgeWithoutAnIdempotencyKeyIsFourHundred(t *testing.T) {
	f := newFakePurge()
	got := servePurge(t, f).do(http.MethodPost, purgePath, purgeBody, nil)
	if got.status != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400: %s", got.status, got.raw)
	}
	if f.called() != 0 {
		t.Fatal("the product was called without an idempotency key")
	}
}

// Review focus 5: free text on an erasure request never leaves this service.
func TestPurgeDropsFreeTextOnAnErasureRequest(t *testing.T) {
	f := newFakePurge()
	servePurge(t, f).purge(`{"store_slugs":["acme"],"reason_code":"erasure_request","reason":"Jane Doe asked"}`).data(t)
	if strings.Contains(f.sent, "Jane") || strings.Contains(f.sent, `"reason"`) {
		t.Errorf("free text forwarded on an erasure request: %s", f.sent)
	}
}

func TestPurgeMapsTheProductsAnswers(t *testing.T) {
	cases := []struct {
		name       string
		status     int
		body       string
		wantStatus int
		wantText   string
	}{
		{"stale preview", 409, `{"error":"confirmation_mismatch","expected":["acme","b"]}`, 409, "the store changed since the preview — review it again"},
		// mark8ly's own check under its teardown lock (mark8ly#1372): an operator
		// unsuspended the store after our preview. Nothing was deleted, so it must
		// read as a refusal, never as an unconfirmed (possibly done) delete.
		{"unsuspended meanwhile", 409, `{"error":"not_suspended","message":"only a suspended store can be deleted"}`, 409, "only a suspended store can be deleted"},
		{"already gone", 404, `{"error":"tenant_not_found"}`, 404, "no such store (it may already be deleted)"},
		{"bad reason", 400, `{"error":"invalid_reason_code"}`, 400, "invalid_reason_code"},
		{"bad request", 400, `{"error":"invalid_request"}`, 400, "invalid_request"},
		{"local cleanup pending", 500, `{"error":"purge_incomplete"}`, 502, "deleted, but mark8ly's local cleanup is still running; it retries on its own"},
		{"unaudited", 500, `{"error":"purge_unaudited"}`, 500, "deleted, but mark8ly could not write its audit row"},
		{"no route", 404, `404 page not found`, 501, "mark8ly does not offer store deletion"},
		{"upstream down", 503, `{"error":"upstream_unavailable"}`, 503, ""},
		{"product error", 500, `{"error":"internal_error"}`, 503, ""},
	}
	for _, c := range cases {
		f := newFakePurge()
		f.purgeStatus, f.purgeBody = c.status, c.body
		got := servePurge(t, f).purge(purgeBody)
		if got.status != c.wantStatus {
			t.Errorf("%s: status = %d, want %d: %s", c.name, got.status, c.wantStatus, got.raw)
		}
		if c.wantText != "" && !strings.Contains(got.raw, c.wantText) {
			t.Errorf("%s: body = %s, want %q", c.name, got.raw, c.wantText)
		}
	}
}

// Review focus 4: a retry after success finds the tenant gone at the preview
// and answers 404 without sending a second purge.
func TestPurgeRetriedAfterSuccessIsFourOhFourAndSendsNothing(t *testing.T) {
	f := newFakePurge()
	f.previewStatus, f.previewBody = 404, `{"error":"tenant_not_found"}`
	got := servePurge(t, f).purge(purgeBody)
	if got.status != http.StatusNotFound || !strings.Contains(got.raw, "it may already be deleted") {
		t.Fatalf("status = %d, want 404 already deleted: %s", got.status, got.raw)
	}
	if f.purged() {
		t.Fatal("a second purge was sent")
	}
}

func TestPurgePreviewMapsTheProductsAnswers(t *testing.T) {
	cases := []struct {
		name       string
		status     int
		body       string
		wantStatus int
	}{
		{"gone", 404, `{"error":"tenant_not_found"}`, 404},
		{"no route", 404, `404 page not found`, 501},
		{"bad id", 400, `{"error":"invalid_tenant_id"}`, 400},
		{"down", 503, `{"error":"upstream_unavailable"}`, 503},
	}
	for _, c := range cases {
		f := newFakePurge()
		f.previewStatus, f.previewBody = c.status, c.body
		got := servePurge(t, f).get(previewPath)
		if got.status != c.wantStatus {
			t.Errorf("%s: status = %d, want %d: %s", c.name, got.status, c.wantStatus, got.raw)
		}
	}
}

func TestPurgePreviewRejectsQueryParameters(t *testing.T) {
	f := newFakePurge()
	if got := servePurge(t, f).get(previewPath + "?status=suspended"); got.status != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", got.status)
	}
}

func TestPurgeWithAnIdNamingNoProductIsFourHundred(t *testing.T) {
	f := newFakePurge()
	a := servePurge(t, f)
	for _, path := range []string{"/v1/tenants/t1/purge", "/v1/tenants/kora:t1/purge"} {
		if got := a.do(http.MethodPost, path, purgeBody, withKey("k")); got.status != http.StatusBadRequest {
			t.Errorf("%s = %d, want 400", path, got.status)
		}
	}
	if f.called() != 0 {
		t.Fatal("the product was called")
	}
}
