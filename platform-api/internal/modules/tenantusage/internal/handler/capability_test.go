package handler_test

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/tenantusage/internal/handler"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
)

// Ranges over RouteTable so a route added without a capability decision turns
// the suite red. `billing`: per-store usage sits beside revenue on the Billing
// page and carries each store's GMV.
func TestEveryRouteNamesItsCapability(t *testing.T) {
	want := map[string]auth.Capability{"GET /v1/tenant-usage": auth.CapBilling}
	for _, r := range handler.RouteTable {
		key := r.Method + " " + r.Pattern
		if _, ok := want[key]; !ok {
			t.Errorf("route %s has no capability case in this test — decide one and add it", key)
		}
	}
	if len(handler.RouteTable) != len(want) {
		t.Errorf("RouteTable has %d routes, this test names %d", len(handler.RouteTable), len(want))
	}
}

func TestEveryRouteRefusesAPrincipalWithoutBilling(t *testing.T) {
	for _, role := range []string{"read", "platform"} {
		a := serveWith(t, http.HandlerFunc(product), []string{productSlug}, role)
		if got := a.get(usagePath + "?source=mark8ly&month=2026-11"); got.status != http.StatusForbidden {
			t.Errorf("with %s: status = %d, want 403: %s", role, got.status, got.raw)
		}
		a.noCall()
	}
}

func TestTheSameRequestWithBillingSucceeds(t *testing.T) {
	if got := serve(t).get(usagePath + "?source=mark8ly&month=2026-11"); got.status != http.StatusOK {
		t.Errorf("status = %d, want 200: %s", got.status, got.raw)
	}
}

func TestAnUnauthenticatedRequestIs401(t *testing.T) {
	a := serve(t)
	rec := httptest.NewRecorder()
	a.handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, usagePath+"?source=mark8ly", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401: %s", rec.Code, rec.Body.String())
	}
}
