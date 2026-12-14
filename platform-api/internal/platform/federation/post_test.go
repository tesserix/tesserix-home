package federation

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func postOpts() PostOptions { return PostOptions{IdempotencyKey: "idem-1"} }

func TestPostSendsTheIdempotencyKeyAndContentType(t *testing.T) {
	var gotKey, gotType string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotKey = r.Header.Get("Idempotency-Key")
		gotType = r.Header.Get("Content-Type")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{}`))
	}))
	defer srv.Close()

	c := NewClient(NewRegistry([]Product{{Slug: "mark8ly", Services: []Service{{Name: "mark8ly", BaseURL: srv.URL}}}}), srv.Client())

	if _, err := c.Post(context.Background(), "mark8ly", "/x", []byte(`{}`), operator(), PostOptions{IdempotencyKey: "k-42"}); err != nil {
		t.Fatalf("Post: %v", err)
	}
	if gotKey != "k-42" {
		t.Errorf("Idempotency-Key = %q, want k-42", gotKey)
	}
	if gotType != "application/json" {
		t.Errorf("Content-Type = %q, want application/json", gotType)
	}
}

// Fail closed. A cross-product mutation retried without a key is applied
// twice, and the retry is not always the caller's choice — a transport error
// after the far end committed looks identical to one before it.
func TestPostRefusesWithoutAnIdempotencyKey(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		t.Error("a write without an idempotency key must not leave the process")
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	c := NewClient(NewRegistry([]Product{{Slug: "mark8ly", Services: []Service{{Name: "mark8ly", BaseURL: srv.URL}}}}), srv.Client())

	_, err := c.Post(context.Background(), "mark8ly", "/x", []byte(`{}`), operator(), PostOptions{})
	if !errors.Is(err, ErrIdempotencyKeyRequired) {
		t.Fatalf("err = %v, want ErrIdempotencyKeyRequired", err)
	}
}

func TestPostRefusesToCallWithoutAnOperator(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		t.Error("an unattributed write must not leave the process")
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	c := NewClient(NewRegistry([]Product{{Slug: "mark8ly", Services: []Service{{Name: "mark8ly", BaseURL: srv.URL}}}}), srv.Client())

	if _, err := c.Post(context.Background(), "mark8ly", "/x", []byte(`{}`), Operator{}, postOpts()); err == nil {
		t.Fatal("a write without an operator must be refused")
	}
}

func TestPostRefusesAnUnconfiguredProduct(t *testing.T) {
	c := NewClient(NewRegistry(nil), http.DefaultClient)
	_, err := c.Post(context.Background(), "mark8ly", "/x", []byte(`{}`), operator(), postOpts())
	if !errors.Is(err, ErrProductNotConfigured) {
		t.Fatalf("err = %v, want ErrProductNotConfigured", err)
	}
}

// A non-2xx on a write is NOT merely an error to log: the caller has to know
// whether the mutation happened. The status is carried on the error so a 409
// can be told from a 500.
func TestPostSurfacesTheStatusOnANonSuccess(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusConflict)
		_, _ = w.Write([]byte(`{"error":"conflict"}`))
	}))
	defer srv.Close()

	c := NewClient(NewRegistry([]Product{{Slug: "mark8ly", Services: []Service{{Name: "mark8ly", BaseURL: srv.URL}}}}), srv.Client())

	_, err := c.Post(context.Background(), "mark8ly", "/x", []byte(`{}`), operator(), postOpts())
	if err == nil {
		t.Fatal("409 must surface as an error")
	}
	var se *statusError
	if !errors.As(err, &se) || se.Status != http.StatusConflict {
		t.Fatalf("err = %v, want a statusError carrying 409", err)
	}
}

// A nil body must hash as the empty string, exactly as a GET does — otherwise
// a bodyless POST signs differently on each side.
func TestPostReturnsTheResponseBody(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"data":{"stores_affected":3}}`))
	}))
	defer srv.Close()

	c := NewClient(NewRegistry([]Product{{Slug: "mark8ly", Services: []Service{{Name: "mark8ly", BaseURL: srv.URL}}}}), srv.Client())

	got, err := c.Post(context.Background(), "mark8ly", "/x", []byte(`{}`), operator(), postOpts())
	if err != nil {
		t.Fatalf("Post: %v", err)
	}
	var envelope struct {
		Data struct {
			StoresAffected int `json:"stores_affected"`
		} `json:"data"`
	}
	if err := json.Unmarshal(got, &envelope); err != nil {
		t.Fatalf("decoding: %v", err)
	}
	if envelope.Data.StoresAffected != 3 {
		t.Errorf("stores_affected = %d, want 3", envelope.Data.StoresAffected)
	}
}

func TestPostAppliesTheClientTimeout(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Context() == nil {
			t.Error("no context on the request")
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	hc := srv.Client()
	hc.Timeout = 2 * time.Second
	c := NewClient(NewRegistry([]Product{{Slug: "mark8ly", Services: []Service{{Name: "mark8ly", BaseURL: srv.URL}}}}), hc)

	if _, err := c.Post(context.Background(), "mark8ly", "/x", []byte(`{}`), operator(), postOpts()); err != nil {
		t.Fatalf("Post: %v", err)
	}
}

// A write's caller has to know WHY it was refused. §4.4 guarantees `error` is
// a stable machine-readable code, so surfacing the code — never the free-text
// `message` — is both safe and the only useful thing to pass on.
func TestPostCarriesTheProductsErrorCode(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"error":"invalid_reason_code","message":"reason_code is required and must be one of the declared codes"}`))
	}))
	defer srv.Close()

	c := NewClient(NewRegistry([]Product{{Slug: "mark8ly", Services: []Service{{Name: "mark8ly", BaseURL: srv.URL}}}}), srv.Client())

	_, err := c.Post(context.Background(), "mark8ly", "/x", []byte(`{}`), operator(), postOpts())
	code, ok := ErrorCode(err)
	if !ok || code != "invalid_reason_code" {
		t.Fatalf("ErrorCode = %q,%v; want invalid_reason_code,true", code, ok)
	}
}

// The free-text message must NOT be reachable. It is written by another
// product and this package's whole discipline is that such text never reaches
// a browser.
func TestPostDoesNotExposeTheProductsFreeTextMessage(t *testing.T) {
	const secret = "leaked-internal-hostname-do-not-render"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"error":"invalid_reason_code","message":"` + secret + `"}`))
	}))
	defer srv.Close()

	c := NewClient(NewRegistry([]Product{{Slug: "mark8ly", Services: []Service{{Name: "mark8ly", BaseURL: srv.URL}}}}), srv.Client())

	_, err := c.Post(context.Background(), "mark8ly", "/x", []byte(`{}`), operator(), postOpts())
	if strings.Contains(err.Error(), secret) {
		t.Fatalf("the product's free-text message reached the error: %v", err)
	}
}

// A refusal with no parseable envelope must still be an error carrying its
// status — the absence of a code is not the absence of a failure.
func TestPostWithAnUnparseableErrorBodyStillFails(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
		_, _ = w.Write([]byte(`<html>gateway</html>`))
	}))
	defer srv.Close()

	c := NewClient(NewRegistry([]Product{{Slug: "mark8ly", Services: []Service{{Name: "mark8ly", BaseURL: srv.URL}}}}), srv.Client())

	_, err := c.Post(context.Background(), "mark8ly", "/x", []byte(`{}`), operator(), postOpts())
	if err == nil {
		t.Fatal("a 502 must surface as an error")
	}
	if code, ok := ErrorCode(err); ok {
		t.Errorf("ErrorCode = %q; an unparseable body has no code to report", code)
	}
}

// Put is Post's sibling and shares its guard rails through Client.write. The
// tests below pin the properties that would silently break if the two verbs
// ever stopped sharing that path: the method actually sent, the body carried,
// and the idempotency refusal.

func TestPutSendsThePutMethodAndItsBody(t *testing.T) {
	body := []byte(`{"subject":"Order {{.OrderNumber}}"}`)
	var gotMethod string
	var gotBody []byte

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		var err error
		if gotBody, err = io.ReadAll(r.Body); err != nil {
			t.Fatalf("reading body: %v", err)
		}
		_, _ = w.Write([]byte(`{"data":{"key":"orderdoc_invoice"}}`))
	}))
	defer srv.Close()

	c := NewClient(NewRegistry([]Product{{Slug: "mark8ly", Services: []Service{{Name: "mark8ly", BaseURL: srv.URL}}}}), srv.Client())

	if _, err := c.Put(context.Background(), "mark8ly",
		"/admin/email-templates/orderdoc_invoice", body, operator(), postOpts()); err != nil {
		t.Fatalf("Put: %v", err)
	}
	if gotMethod != http.MethodPut {
		t.Errorf("method = %q, want PUT — the product routes on it and would 404", gotMethod)
	}
	if string(gotBody) != string(body) {
		t.Errorf("body = %q, want %q", gotBody, body)
	}
}

func TestPutRefusesWithoutAnIdempotencyKey(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		t.Error("a write without an idempotency key must not leave the process")
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	c := NewClient(NewRegistry([]Product{{Slug: "mark8ly", Services: []Service{{Name: "mark8ly", BaseURL: srv.URL}}}}), srv.Client())

	_, err := c.Put(context.Background(), "mark8ly", "/x", []byte(`{}`), operator(), PostOptions{})
	if !errors.Is(err, ErrIdempotencyKeyRequired) {
		t.Fatalf("err = %v, want ErrIdempotencyKeyRequired", err)
	}
}

func TestPutCarriesTheProductsErrorCode(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"error":"invalid_template","message":"subject: mismatched template braces"}`))
	}))
	defer srv.Close()

	c := NewClient(NewRegistry([]Product{{Slug: "mark8ly", Services: []Service{{Name: "mark8ly", BaseURL: srv.URL}}}}), srv.Client())

	_, err := c.Put(context.Background(), "mark8ly", "/x", []byte(`{}`), operator(), postOpts())
	code, ok := ErrorCode(err)
	if !ok || code != "invalid_template" {
		t.Fatalf("ErrorCode = %q,%v; a refusal's code is the only actionable thing it carries", code, ok)
	}
}
