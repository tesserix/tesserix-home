package handler_test

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/delivery/internal/handler"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
)

type routeCase struct {
	target string
	body   string
	want   int
}

func caseFor(t *testing.T, r handler.Route) routeCase {
	t.Helper()
	switch r.Method + " " + r.Pattern {
	case "GET /v1/delivery/outbox":
		return routeCase{target: outboxPath + "?source=mark8ly", want: http.StatusOK}
	case "GET /v1/delivery/email-sends":
		return routeCase{target: emailPath + "?source=mark8ly", want: http.StatusOK}
	case "POST /v1/delivery/outbox/{id}/requeue":
		return routeCase{target: requeuePath + "?source=mark8ly", want: http.StatusOK}
	case "POST /v1/delivery/outbox/{id}/dead-letter":
		return routeCase{target: givePath + "?source=mark8ly", body: `{"reason":"x"}`, want: http.StatusOK}
	case "POST /v1/delivery/outbox/requeue":
		return routeCase{target: bulkPath + "?source=mark8ly", body: `{"ids":["a"]}`, want: http.StatusOK}
	}
	t.Fatalf("%s %s is registered but has no case here — decide its capability and add it", r.Method, r.Pattern)
	return routeCase{}
}

// Ranges over RouteTable so a route added without a capability decision turns
// the suite red. Every route is `platform` alone: an operator retrying a
// background job is the same authority as reading it, and it is what mark8ly's
// middleware checks.
func TestEveryRouteNamesItsCapability(t *testing.T) {
	want := map[string][]auth.Capability{
		"GET /v1/delivery/outbox":                   {auth.CapPlatform},
		"GET /v1/delivery/email-sends":              {auth.CapPlatform},
		"POST /v1/delivery/outbox/{id}/requeue":     {auth.CapPlatform},
		"POST /v1/delivery/outbox/{id}/dead-letter": {auth.CapPlatform},
		"POST /v1/delivery/outbox/requeue":          {auth.CapPlatform},
	}
	for _, r := range handler.RouteTable {
		key := r.Method + " " + r.Pattern
		if _, ok := want[key]; !ok {
			t.Errorf("route %s has no capability case in this test — decide one and add it", key)
		}
		caseFor(t, r)
		if r.Write != (r.Method == http.MethodPost) {
			t.Errorf("route %s: Write=%v disagrees with its verb", key, r.Write)
		}
	}
	if len(handler.RouteTable) != len(want) {
		t.Errorf("RouteTable has %d routes, this test names %d", len(handler.RouteTable), len(want))
	}
}

func (a *api) exercise(r handler.Route, c routeCase) response {
	a.t.Helper()
	headers := map[string]string{}
	if r.Write {
		headers["Idempotency-Key"] = "k-1"
	}
	return a.do(r.Method, c.target, c.body, headers)
}

func TestEveryRouteRefusesAPrincipalWithoutTheSurfaceCapability(t *testing.T) {
	// A valid session holding `read`, which is console entry and nothing else.
	a := serveWith(t, http.HandlerFunc(product), []string{productSlug}, []string{productSlug}, "read")
	for _, r := range handler.RouteTable {
		got := a.exercise(r, caseFor(t, r))
		if got.status != http.StatusForbidden {
			t.Errorf("%s %s = %d, want 403: %s", r.Method, r.Pattern, got.status, got.raw)
		}
	}
	a.noCall()
}

// The companion: the same requests with the capability held, so the refusal
// above proves the capability was the only thing in the way.
func TestTheSameRequestsWithTheCapabilitySucceed(t *testing.T) {
	a := serve(t)
	for _, r := range handler.RouteTable {
		c := caseFor(t, r)
		if got := a.exercise(r, c); got.status != c.want {
			t.Errorf("%s %s with platform = %d, want %d: %s", r.Method, r.Pattern, got.status, c.want, got.raw)
		}
	}
}

func TestAnUnauthenticatedRequestIs401AndNot403(t *testing.T) {
	a := serve(t)
	req := httptest.NewRequest(http.MethodGet, strings.TrimSpace(outboxPath), nil)
	rec := httptest.NewRecorder()
	a.handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401: %s", rec.Code, rec.Body.String())
	}
}
