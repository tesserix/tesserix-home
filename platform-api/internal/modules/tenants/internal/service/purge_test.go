package service

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/tesserix/tesserix-home/platform-api/internal/platform/federation"
)

// purgeProduct stands in for mark8ly's two purge routes and records every call,
// so a test can prove the destructive POST was never made.
type purgeProduct struct {
	previewStatus int
	previewBody   string
	purgeStatus   int
	purgeBody     string

	calls     []string
	purgeSent string
	idemKey   string
}

func (p *purgeProduct) server(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p.calls = append(p.calls, r.Method+" "+r.URL.Path)
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/admin/tenants/t1/purge/preview":
			w.WriteHeader(p.previewStatus)
			_, _ = w.Write([]byte(p.previewBody))
		case r.Method == http.MethodPost && r.URL.Path == "/admin/tenants/t1/purge":
			raw, _ := io.ReadAll(r.Body)
			p.purgeSent = string(raw)
			p.idemKey = r.Header.Get("Idempotency-Key")
			w.WriteHeader(p.purgeStatus)
			_, _ = w.Write([]byte(p.purgeBody))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func (p *purgeProduct) purged() bool {
	for _, c := range p.calls {
		if c == "POST /admin/tenants/t1/purge" {
			return true
		}
	}
	return false
}

const (
	suspendedPreview = `{"data":{"tenant_id":"t1","tenant_name":"Acme","status":"suspended","store_slugs":["acme"],"tables":[{"table":"orders","rows":12}],"total_rows":12}}`
	activePreview    = `{"data":{"tenant_id":"t1","tenant_name":"Acme","status":"active","store_slugs":["acme"],"tables":[],"total_rows":0}}`
	purgeOK          = `{"data":{"tenant_id":"t1","tenant_name":"Acme","store_ids":["s1"],"store_slugs":["acme"],"reason_code":"abandoned","tables":[{"table":"orders","rows":12}],"total_rows":12,"purged_at":"2026-12-16T10:00:00Z"}}`
)

func suspended() *purgeProduct {
	return &purgeProduct{previewStatus: 200, previewBody: suspendedPreview, purgeStatus: 200, purgeBody: purgeOK}
}

func purgeService(t *testing.T, p *purgeProduct) *Service {
	t.Helper()
	srv := p.server(t)
	fed := federation.NewClient(federation.NewRegistry([]federation.Product{
		{Slug: "mark8ly", Services: []federation.Service{{Name: "mark8ly", BaseURL: srv.URL, Entities: []string{"tenants"}}}}}), srv.Client())
	return New(fed, []string{"mark8ly"}, testLogger())
}

func purgeIn() PurgeRequest {
	return PurgeRequest{StoreSlugs: []string{"acme"}, ReasonCode: "abandoned", Reason: "never finished onboarding"}
}

func TestPurgePreviewAsksTheOwningProductAboutItsOwnId(t *testing.T) {
	p := suspended()
	got, err := purgeService(t, p).PurgePreview(context.Background(), op(), "mark8ly:t1")
	if err != nil {
		t.Fatalf("PurgePreview: %v", err)
	}
	if got.TenantName != "Acme" || got.Status != "suspended" || got.TotalRows != 12 ||
		len(got.StoreSlugs) != 1 || len(got.Tables) != 1 || got.Tables[0].Rows != 12 {
		t.Errorf("preview = %+v, want the product's answer", got)
	}
	if p.purged() {
		t.Error("a preview must never call the purge")
	}
}

// Review focus 1: the status is re-read from the product immediately before
// the purge, so no caller — not the console, not a direct API request — can
// purge a tenant that is not suspended.
func TestPurgeRefusesATenantThatIsNotSuspended(t *testing.T) {
	p := suspended()
	p.previewBody = activePreview
	_, err := purgeService(t, p).Purge(context.Background(), op(), "mark8ly:t1", purgeIn(), "idem-1")
	if !errors.Is(err, ErrNotSuspended) {
		t.Fatalf("err = %v, want ErrNotSuspended", err)
	}
	if p.purged() {
		t.Fatal("the purge was sent for a tenant that is not suspended")
	}
}

// A preview that cannot be read is not a preview that said "suspended".
func TestPurgeRefusesWhenThePreviewCannotBeRead(t *testing.T) {
	p := suspended()
	p.previewStatus, p.previewBody = http.StatusServiceUnavailable, `{"error":"upstream_unavailable"}`
	if _, err := purgeService(t, p).Purge(context.Background(), op(), "mark8ly:t1", purgeIn(), "idem-1"); err == nil {
		t.Fatal("want an error when the preview fails")
	}
	if p.purged() {
		t.Fatal("the purge was sent without a readable preview")
	}
}

// Review focus 4: after a successful purge the tenant is gone, so a retry's
// preview answers tenant_not_found and nothing is sent a second time.
func TestPurgeOfAnAlreadyDeletedTenantSendsNothing(t *testing.T) {
	p := suspended()
	p.previewStatus, p.previewBody = http.StatusNotFound, `{"error":"tenant_not_found","message":"tenant not found"}`
	_, err := purgeService(t, p).Purge(context.Background(), op(), "mark8ly:t1", purgeIn(), "idem-1")
	if code, _ := federation.ErrorCode(err); code != "tenant_not_found" {
		t.Fatalf("err = %v, want the product's tenant_not_found", err)
	}
	if p.purged() {
		t.Fatal("the purge was sent for a tenant that no longer exists")
	}
}

func TestPurgeSendsTheConfirmationReasonAndKey(t *testing.T) {
	p := suspended()
	res, err := purgeService(t, p).Purge(context.Background(), op(), "mark8ly:t1", purgeIn(), "idem-7")
	if err != nil {
		t.Fatalf("Purge: %v", err)
	}
	var sent map[string]any
	if err := json.Unmarshal([]byte(p.purgeSent), &sent); err != nil {
		t.Fatalf("sent body: %v (%s)", err, p.purgeSent)
	}
	slugs, _ := sent["store_slugs"].([]any)
	if len(slugs) != 1 || slugs[0] != "acme" || sent["reason_code"] != "abandoned" || sent["reason"] != "never finished onboarding" {
		t.Errorf("sent = %v", sent)
	}
	if p.idemKey != "idem-7" {
		t.Errorf("Idempotency-Key = %q, want idem-7", p.idemKey)
	}
	if res.TotalRows != 12 || res.TenantName != "Acme" || res.PurgedAt == "" {
		t.Errorf("result = %+v, want the product's report", res)
	}
}

// A tenant with no stores is confirmed with [], and mark8ly refuses an absent
// list — so an empty slice must not be serialised as null.
func TestPurgeSendsAnEmptyStoreListAsAnArray(t *testing.T) {
	p := suspended()
	in := purgeIn()
	in.StoreSlugs = []string{}
	if _, err := purgeService(t, p).Purge(context.Background(), op(), "mark8ly:t1", in, "idem-1"); err != nil {
		t.Fatalf("Purge: %v", err)
	}
	var sent map[string]json.RawMessage
	_ = json.Unmarshal([]byte(p.purgeSent), &sent)
	if string(sent["store_slugs"]) != "[]" {
		t.Errorf("store_slugs = %s, want []", sent["store_slugs"])
	}
}

// Review focus 5, defended here as well as in the console: free text on an
// erasure request is never forwarded.
func TestPurgeNeverForwardsFreeTextOnAnErasureRequest(t *testing.T) {
	p := suspended()
	in := purgeIn()
	in.ReasonCode, in.Reason = "erasure_request", "Jane Doe, jane@example.test, asked us to erase"
	if _, err := purgeService(t, p).Purge(context.Background(), op(), "mark8ly:t1", in, "idem-1"); err != nil {
		t.Fatalf("Purge: %v", err)
	}
	var sent map[string]any
	_ = json.Unmarshal([]byte(p.purgeSent), &sent)
	if _, present := sent["reason"]; present {
		t.Errorf("reason was forwarded on an erasure request: %s", p.purgeSent)
	}
}

// A bare 404 is mark8ly without teardown wired: the route does not exist.
func TestPurgePreviewOnAProductWithoutTheRouteIsUnsupported(t *testing.T) {
	p := &purgeProduct{previewStatus: http.StatusNotFound, previewBody: `404 page not found`}
	_, err := purgeService(t, p).PurgePreview(context.Background(), op(), "mark8ly:t1")
	if !errors.Is(err, ErrPurgeUnsupported) {
		t.Fatalf("err = %v, want ErrPurgeUnsupported", err)
	}
}

func TestPurgeOnAProductWithoutTheRouteIsUnsupported(t *testing.T) {
	p := suspended()
	p.purgeStatus, p.purgeBody = http.StatusNotFound, `404 page not found`
	_, err := purgeService(t, p).Purge(context.Background(), op(), "mark8ly:t1", purgeIn(), "idem-1")
	if !errors.Is(err, ErrPurgeUnsupported) {
		t.Fatalf("err = %v, want ErrPurgeUnsupported", err)
	}
}

func TestPurgeKeepsTheProductsRefusalCode(t *testing.T) {
	p := suspended()
	p.purgeStatus, p.purgeBody = http.StatusConflict, `{"error":"confirmation_mismatch","expected":["acme","acme-2"]}`
	_, err := purgeService(t, p).Purge(context.Background(), op(), "mark8ly:t1", purgeIn(), "idem-1")
	if code, _ := federation.ErrorCode(err); code != "confirmation_mismatch" {
		t.Fatalf("err = %v, want confirmation_mismatch", err)
	}
}

func TestPurgeRefusesAnIdThatNamesNoProduct(t *testing.T) {
	for _, id := range []string{"t1", "kora:t1"} {
		p := suspended()
		_, err := purgeService(t, p).Purge(context.Background(), op(), id, purgeIn(), "idem-1")
		if !errors.Is(err, ErrUnknownSource) {
			t.Errorf("%s: err = %v, want ErrUnknownSource", id, err)
		}
		if len(p.calls) != 0 {
			t.Errorf("%s: the product was called: %v", id, p.calls)
		}
	}
}
