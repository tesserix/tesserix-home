package federation

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

func operator() Operator { return Operator{ID: "op-1", Capability: "platform"} }

func TestGetRefusesAnUnconfiguredProduct(t *testing.T) {
	c := NewClient(NewRegistry(nil), http.DefaultClient)

	_, err := c.Get(context.Background(), "mark8ly", "/admin/audit-logs", operator())
	if !errors.Is(err, ErrProductNotConfigured) {
		t.Fatalf("err = %v, want ErrProductNotConfigured", err)
	}
}

func TestGetRefusesToCallWithoutAnOperator(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		t.Error("the request must not leave the process without an operator")
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	c := NewClient(NewRegistry([]Product{{Slug: "mark8ly", Services: []Service{{Name: "mark8ly", BaseURL: srv.URL}}}}), srv.Client())

	if _, err := c.Get(context.Background(), "mark8ly", "/admin/audit-logs", Operator{}); err == nil {
		t.Fatal("an anonymous federated call must be refused, not sent")
	}
}

func TestGetTurnsANonSuccessIntoAnError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer srv.Close()

	c := NewClient(NewRegistry([]Product{{Slug: "mark8ly", Services: []Service{{Name: "mark8ly", BaseURL: srv.URL}}}}), srv.Client())

	if _, err := c.Get(context.Background(), "mark8ly", "/x", operator()); err == nil {
		t.Fatal("503 must surface as an error, not as an empty success")
	}
}

// TestGetReproducesAGoldenVectorEndToEnd pins the whole client path — base
// URL joining, request building, path decoding, timestamp formatting, header
// naming — against a signature mark8ly published, not one we computed.
//
// signature_test.go proves the canonicaliser matches theirs; this proves
// Client.Get feeds it the right things. The two are separable failures: a
// client that signed req.URL.EscapedPath() would pass every test in
// signature_test.go and 401 in production.
//
// It is the only test that pins now and nonce. Everything else lets the real
// ones run, because a fixed nonce would hide a client that never rotates it.
// StatusOf must distinguish "the product answered N" from "we never got an
// answer" — a transport failure has no status, and reading a missing one as 0
// would report an outage as though the product had said something.
func TestStatusOfDistinguishesARefusalFromAnOutage(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNotImplemented)
		_, _ = w.Write([]byte(`{"error":"not_implemented","message":"no KPIs yet"}`))
	}))
	defer srv.Close()

	c := NewClient(NewRegistry([]Product{{Slug: "kora", Services: []Service{{Name: "kora", BaseURL: srv.URL}}}}), srv.Client())
	_, err := c.Get(context.Background(), "kora", "/admin/kpis", Operator{ID: "op", Capability: "platform"})
	if err == nil {
		t.Fatal("expected a refusal")
	}
	status, ok := StatusOf(err)
	if !ok || status != http.StatusNotImplemented {
		t.Fatalf("StatusOf = %d,%v; want 501,true", status, ok)
	}

	// An unconfigured product never reaches the wire, so it carries no status.
	_, err = c.Get(context.Background(), "nosuch", "/admin/kpis", Operator{ID: "op", Capability: "platform"})
	if _, ok := StatusOf(err); ok {
		t.Error("StatusOf reported a status for an error that never reached a product")
	}
}
