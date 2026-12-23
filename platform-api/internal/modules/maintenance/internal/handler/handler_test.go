package handler

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/maintenance/internal/service"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/idempotency"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/productscope"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/write"
)

// DB-free, like the announcements handler tests: these are the gates and the
// fail-open contract, and they must run everywhere.

const (
	testProject = "386377618200461939"
	machineSubj = "machine-subject-1"
)

type stubParser struct{ claims *auth.Claims }

func (s stubParser) Parse(context.Context, string) (*auth.Claims, error) { return s.claims, nil }

// fakeStore records what it was asked and answers with what it was given.
type fakeStore struct {
	state   service.State
	err     error
	product string
	env     string
	input   *service.Input
	actor   string
}

func (f *fakeStore) Current(_ context.Context, product, env string) (service.State, error) {
	f.product, f.env = product, env
	return f.state, f.err
}

func (f *fakeStore) History(context.Context, string, string) ([]service.Change, error) {
	return []service.Change{}, f.err
}

func (f *fakeStore) Set(_ context.Context, actor, product, env string, in service.Input, _ *idempotency.Key) (write.Result, error) {
	f.actor, f.product, f.env, f.input = actor, product, env, &in
	if f.err != nil {
		return write.Result{}, f.err
	}
	return write.Result{Status: 200, Body: json.RawMessage(`{"maintenance":{"active":true}}`)}, nil
}

func muxFor(store Store, reg *productscope.Registry, roles ...string) *http.ServeMux {
	return muxWithDev(store, reg, nil, roles...)
}

func muxWithDev(store Store, reg *productscope.Registry, devSubjects []string, roles ...string) *http.ServeMux {
	verifier := auth.NewVerifier(stubParser{claims: &auth.Claims{
		Subject:   machineSubj,
		ClientID:  "some-client",
		Audience:  []string{testProject},
		Issuer:    "https://auth.tesserix.app",
		ExpiresAt: time.Now().Add(30 * time.Minute),
		Roles:     roles,
	}}, testProject)
	mux := http.NewServeMux()
	New(store, slog.New(slog.NewTextHandler(io.Discard, nil)), reg, devSubjects).Routes(mux, verifier)
	return mux
}

func call(mux *http.ServeMux, method, path, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer a.b.c")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

func mapped() *productscope.Registry {
	return productscope.NewRegistry(map[string]string{machineSubj: "mark8ly"})
}

func decode(t *testing.T, rec *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("body is not JSON: %v: %s", err, rec.Body.String())
	}
	return out
}

func on() service.State {
	msg := "Back soon"
	at := time.Date(2026, 12, 24, 10, 0, 0, 0, time.UTC)
	return service.State{Active: true, Surfaces: []string{"storefront", "admin"}, Message: &msg, UpdatedAt: &at}
}

// ---- the product read ---------------------------------------------------

func TestTheProductReadAnswersOn(t *testing.T) {
	store := &fakeStore{state: on()}
	rec := call(muxFor(store, mapped(), "read-maintenance"), http.MethodGet, "/v1/maintenance", "")

	if rec.Code != http.StatusOK {
		t.Fatalf("got %d: %s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Cache-Control"); got != "max-age=30" {
		t.Errorf("cache-control %q, want max-age=30", got)
	}
	if store.product != "mark8ly" || store.env != service.Production {
		t.Errorf("read %q/%q, want the caller's scoped product in production", store.product, store.env)
	}
	m := decode(t, rec)["data"].(map[string]any)["maintenance"].(map[string]any)
	if m["active"] != true || m["message"] != "Back soon" || m["updated_at"] != "2026-12-24T10:00:00Z" {
		t.Errorf("unexpected body %v", m)
	}
	for _, leaked := range []string{"changed_by", "actor", "updated_by"} {
		if _, ok := m[leaked]; ok {
			t.Errorf("the product read exposes %q", leaked)
		}
	}
}

func TestTheProductReadAnswersOffWithEmptySurfaces(t *testing.T) {
	rec := call(muxFor(&fakeStore{state: service.Off()}, mapped(), "read-maintenance"), http.MethodGet, "/v1/maintenance", "")

	if rec.Code != http.StatusOK {
		t.Fatalf("got %d", rec.Code)
	}
	m := decode(t, rec)["data"].(map[string]any)["maintenance"].(map[string]any)
	surfaces, ok := m["surfaces"].([]any)
	if m["active"] != false || !ok || len(surfaces) != 0 || m["message"] != nil || m["ends_at"] != nil {
		t.Errorf("off should be active:false, surfaces:[] and nulls, got %v", m)
	}
}

// mark8ly fails open, so an error must never look like maintenance.
func TestAStoreErrorNeverAnswersActive(t *testing.T) {
	store := &fakeStore{state: on(), err: errors.New("database is down")}
	rec := call(muxFor(store, mapped(), "read-maintenance"), http.MethodGet, "/v1/maintenance", "")

	if rec.Code != http.StatusInternalServerError {
		t.Errorf("got %d, want 500", rec.Code)
	}
	if strings.Contains(rec.Body.String(), "active") || strings.Contains(rec.Body.String(), "database is down") {
		t.Errorf("an error body carried state or the cause: %s", rec.Body.String())
	}
	if rec.Header().Get("Cache-Control") == "max-age=30" {
		t.Error("an error was marked cacheable")
	}
}

func TestAProductParameterIsRejected(t *testing.T) {
	store := &fakeStore{state: on()}
	rec := call(muxFor(store, mapped(), "read-maintenance"), http.MethodGet, "/v1/maintenance?product=kora", "")

	if rec.Code != http.StatusBadRequest {
		t.Errorf("got %d, want 400", rec.Code)
	}
	if store.product != "" {
		t.Error("the store was read despite the rejected parameter")
	}
}

func TestAnUnmappedMachineIsRefused(t *testing.T) {
	for name, reg := range map[string]*productscope.Registry{"empty": productscope.NewRegistry(nil), "nil": nil} {
		rec := call(muxFor(&fakeStore{state: on()}, reg, "read-maintenance"), http.MethodGet, "/v1/maintenance", "")
		if rec.Code != http.StatusForbidden || strings.Contains(rec.Body.String(), "active") {
			t.Errorf("%s registry: got %d %s, want a 403 without state", name, rec.Code, rec.Body.String())
		}
	}
}

func TestTheProductReadNeedsItsOwnCapability(t *testing.T) {
	for _, roles := range [][]string{
		{"read-announcements"},
		{"product-support"},
		{"read", "platform", "manage-maintenance"},
	} {
		rec := call(muxFor(&fakeStore{state: on()}, mapped(), roles...), http.MethodGet, "/v1/maintenance", "")
		if rec.Code != http.StatusForbidden {
			t.Errorf("%v got %d, want 403", roles, rec.Code)
		}
	}
}

// ---- the operator routes ------------------------------------------------

func TestAnOperatorWithPlatformCanLookButNotChange(t *testing.T) {
	mux := muxFor(&fakeStore{state: on()}, mapped(), "read", "platform")

	if rec := call(mux, http.MethodGet, "/v1/maintenance/mark8ly", ""); rec.Code != http.StatusOK {
		t.Errorf("read got %d, want 200", rec.Code)
	}
	if rec := call(mux, http.MethodPut, "/v1/maintenance/mark8ly", `{"active":false}`); rec.Code != http.StatusForbidden {
		t.Errorf("write got %d, want 403 without manage-maintenance", rec.Code)
	}
}

func TestTheVerbAloneDoesNotOpenTheSurface(t *testing.T) {
	mux := muxFor(&fakeStore{}, mapped(), "read", "manage-maintenance")
	if rec := call(mux, http.MethodPut, "/v1/maintenance/mark8ly", `{"active":false}`); rec.Code != http.StatusForbidden {
		t.Errorf("got %d, want 403", rec.Code)
	}
}

func TestAProductMachineCannotSwitchIt(t *testing.T) {
	mux := muxFor(&fakeStore{}, mapped(), "read-maintenance")
	for _, m := range []string{http.MethodGet, http.MethodPut} {
		if rec := call(mux, m, "/v1/maintenance/mark8ly", `{"active":true,"surfaces":["admin"]}`); rec.Code != http.StatusForbidden {
			t.Errorf("%s got %d, want 403", m, rec.Code)
		}
	}
}

func TestAHolderSwitchesItAsThemselves(t *testing.T) {
	store := &fakeStore{}
	mux := muxFor(store, mapped(), "read", "platform", "manage-maintenance")
	rec := call(mux, http.MethodPut, "/v1/maintenance/mark8ly",
		`{"active":true,"surfaces":["storefront"],"message":"Upgrading","ends_at":"2030-01-01T00:00:00Z"}`)

	if rec.Code != http.StatusOK {
		t.Fatalf("got %d: %s", rec.Code, rec.Body.String())
	}
	if store.actor != machineSubj || store.product != "mark8ly" || store.input == nil || !store.input.Active ||
		*store.input.Message != "Upgrading" || store.input.EndsAt == nil {
		t.Errorf("unexpected write: actor=%q product=%q input=%+v", store.actor, store.product, store.input)
	}
}

func TestAnUndeclaredProductIs404(t *testing.T) {
	store := &fakeStore{}
	mux := muxFor(store, mapped(), "read", "platform", "manage-maintenance")
	for _, m := range []string{http.MethodGet, http.MethodPut} {
		if rec := call(mux, m, "/v1/maintenance/kora", `{"active":false}`); rec.Code != http.StatusNotFound {
			t.Errorf("%s got %d, want 404", m, rec.Code)
		}
	}
	if store.product != "" {
		t.Error("the store was reached for an undeclared product")
	}
}

func TestARefusedChangeIs422(t *testing.T) {
	store := &fakeStore{err: service.ErrRefused}
	mux := muxFor(store, mapped(), "read", "platform", "manage-maintenance")
	if rec := call(mux, http.MethodPut, "/v1/maintenance/mark8ly", `{"active":true}`); rec.Code != http.StatusUnprocessableEntity {
		t.Errorf("got %d, want 422", rec.Code)
	}
}

func TestMalformedJSONIs400(t *testing.T) {
	mux := muxFor(&fakeStore{}, mapped(), "read", "platform", "manage-maintenance")
	if rec := call(mux, http.MethodPut, "/v1/maintenance/mark8ly", `{`); rec.Code != http.StatusBadRequest {
		t.Errorf("got %d, want 400", rec.Code)
	}
}

// ---- environments --------------------------------------------------------

func TestADevelopmentCallerReadsDevelopment(t *testing.T) {
	store := &fakeStore{state: on()}
	rec := call(muxWithDev(store, mapped(), []string{machineSubj}, "read-maintenance"), http.MethodGet, "/v1/maintenance", "")
	if rec.Code != http.StatusOK || store.env != service.Development {
		t.Fatalf("got %d reading %q, want 200 from development", rec.Code, store.env)
	}
}

func TestAProductCannotPickItsEnvironment(t *testing.T) {
	store := &fakeStore{state: on()}
	rec := call(muxFor(store, mapped(), "read-maintenance"), http.MethodGet, "/v1/maintenance?environment=development", "")
	if rec.Code != http.StatusBadRequest || store.env != "" {
		t.Fatalf("got %d (store read %q), want 400 before any read", rec.Code, store.env)
	}
}

func TestOperatorsChooseTheEnvironment(t *testing.T) {
	for _, tc := range []struct{ query, want string }{{"", service.Production}, {"?environment=development", service.Development}, {"?environment=production", service.Production}} {
		store := &fakeStore{state: service.Off()}
		mux := muxFor(store, mapped(), "platform", "manage-maintenance")
		if rec := call(mux, http.MethodGet, "/v1/maintenance/mark8ly"+tc.query, ""); rec.Code != http.StatusOK || store.env != tc.want {
			t.Errorf("GET %q: %d reading %q, want %q", tc.query, rec.Code, store.env, tc.want)
		}
		store.env = ""
		if rec := call(mux, http.MethodPut, "/v1/maintenance/mark8ly"+tc.query, `{"active":false}`); rec.Code != http.StatusOK || store.env != tc.want {
			t.Errorf("PUT %q: %d writing %q, want %q", tc.query, rec.Code, store.env, tc.want)
		}
	}
}

func TestAnUnknownEnvironmentIsRefused(t *testing.T) {
	store := &fakeStore{state: service.Off()}
	mux := muxFor(store, mapped(), "platform", "manage-maintenance")
	for _, method := range []string{http.MethodGet, http.MethodPut} {
		if rec := call(mux, method, "/v1/maintenance/mark8ly?environment=staging", `{"active":false}`); rec.Code != http.StatusBadRequest {
			t.Errorf("%s: got %d, want 400", method, rec.Code)
		}
	}
	if store.env != "" || store.input != nil {
		t.Error("the store was reached for an unknown environment")
	}
}
