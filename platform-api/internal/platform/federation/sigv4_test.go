package federation

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
)

func signedHTTP(srv *httptest.Server) *http.Client {
	creds := aws.NewCredentialsCache(credentials.NewStaticCredentialsProvider("AKIDEXAMPLE", "secret", "session"))
	return &http.Client{Transport: NewSigV4Transport(srv.Client().Transport, creds, "ap-south-1")}
}

func TestIAMServiceRequestIsSigV4SignedWithTheOperatorToken(t *testing.T) {
	var got *http.Request
	var gotBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = r
		b, _ := io.ReadAll(r.Body)
		gotBody = string(b)
		_, _ = w.Write([]byte(`{}`))
	}))
	defer srv.Close()

	reg := NewRegistry([]Product{{Slug: "mark8ly", Services: []Service{{Name: "mark8ly", BaseURL: srv.URL}}}})
	c := NewClient(reg, signedHTTP(srv))
	op := Operator{ID: "staff-1", Capability: "platform", Token: "h.p.s"}
	if _, err := c.Post(context.Background(), "mark8ly", "/admin/x?a=1", []byte(`{"k":1}`), op, PostOptions{IdempotencyKey: "k1"}); err != nil {
		t.Fatalf("Post: %v", err)
	}

	auth := got.Header.Get("Authorization")
	if !strings.HasPrefix(auth, "AWS4-") || !strings.Contains(auth, "Credential=AKIDEXAMPLE/") || !strings.Contains(auth, "/ap-south-1/lambda/aws4_request") {
		t.Fatalf("Authorization = %q", auth)
	}
	for _, h := range []string{"x-operator-token", "x-platform-operator", "x-platform-capability", "x-amz-content-sha256"} {
		if !strings.Contains(auth, h) {
			t.Errorf("%s is not signed: %q", h, auth)
		}
	}
	if got.Header.Get("X-Operator-Token") != "h.p.s" || got.Header.Get("X-Platform-Operator") != "staff-1" || got.Header.Get("X-Platform-Capability") != "platform" {
		t.Errorf("operator headers = %v", got.Header)
	}
	for _, h := range []string{"X-Platform-Signature", "X-Platform-Timestamp", "X-Platform-Nonce"} {
		if got.Header.Get(h) != "" {
			t.Errorf("%s sent to an iam service", h)
		}
	}
	if gotBody != `{"k":1}` {
		t.Errorf("body = %q", gotBody)
	}
}

// A machine caller (no operator token) forwards no token header at all.
func TestIAMServiceSendsNoTokenHeaderWithoutAToken(t *testing.T) {
	var got http.Header
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = r.Header
		_, _ = w.Write([]byte(`{}`))
	}))
	defer srv.Close()

	reg := NewRegistry([]Product{{Slug: "mark8ly", Services: []Service{{Name: "mark8ly", BaseURL: srv.URL}}}})
	if _, err := NewClient(reg, signedHTTP(srv)).Get(context.Background(), "mark8ly", "/admin/billing/entitlements", operator()); err != nil {
		t.Fatalf("Get: %v", err)
	}
	if _, ok := got["X-Operator-Token"]; ok {
		t.Errorf("x-operator-token sent without a token: %v", got)
	}
}

// Without a signing client an iam service is refused locally rather than
// called unsigned.
func TestIAMServiceWithoutASigningClientIsRefused(t *testing.T) {
	reg := NewRegistry([]Product{{Slug: "mark8ly", Services: []Service{{Name: "mark8ly", BaseURL: "http://127.0.0.1:1"}}}})
	_, err := NewClient(reg, nil).Get(context.Background(), "mark8ly", "/admin/x", operator())
	if err == nil || !strings.Contains(err.Error(), ErrSigning.Error()) {
		t.Fatalf("err = %v, want ErrSigning", err)
	}
}
