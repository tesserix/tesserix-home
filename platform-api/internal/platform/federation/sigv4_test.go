package federation

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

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

	reg := NewRegistry([]Product{{Slug: "mark8ly", Services: []Service{{Name: "mark8ly", BaseURL: srv.URL, Auth: AuthIAM}}}})
	c := NewIAMClient(reg, srv.Client(), signedHTTP(srv))
	op := Operator{ID: "staff-1", Capability: "platform", Token: "h.p.s"}
	if _, err := c.Post(context.Background(), "mark8ly", "/admin/x?a=1", []byte(`{"k":1}`), op, PostOptions{IdempotencyKey: "k1"}); err != nil {
		t.Fatalf("Post: %v", err)
	}

	auth := got.Header.Get("Authorization")
	if !strings.HasPrefix(auth, "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/") || !strings.Contains(auth, "/ap-south-1/lambda/aws4_request") {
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

	reg := NewRegistry([]Product{{Slug: "mark8ly", Services: []Service{{Name: "mark8ly", BaseURL: srv.URL, Auth: AuthIAM}}}})
	if _, err := NewIAMClient(reg, srv.Client(), signedHTTP(srv)).Get(context.Background(), "mark8ly", "/admin/billing/entitlements", operator()); err != nil {
		t.Fatalf("Get: %v", err)
	}
	if _, ok := got["X-Operator-Token"]; ok {
		t.Errorf("x-operator-token sent without a token: %v", got)
	}
}

// Without a signing client an iam service is refused locally rather than
// called unsigned.
func TestIAMServiceWithoutASigningClientIsRefused(t *testing.T) {
	reg := NewRegistry([]Product{{Slug: "mark8ly", Services: []Service{{Name: "mark8ly", BaseURL: "http://127.0.0.1:1", Auth: AuthIAM}}}})
	_, err := NewClient(reg, nil).Get(context.Background(), "mark8ly", "/admin/x", operator())
	if err == nil || !strings.Contains(err.Error(), ErrSigning.Error()) {
		t.Fatalf("err = %v, want ErrSigning", err)
	}
}

// The HMAC path is byte-identical with a SigV4 client configured beside it:
// every published vector still reproduces, and none of it is SigV4-signed.
func TestHMACServiceUnchanged(t *testing.T) {
	for _, v := range loadVectors(t) {
		t.Run(v.Name, func(t *testing.T) {
			var sig, authz string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				sig, authz = r.Header.Get("X-Platform-Signature"), r.Header.Get("Authorization")
				_, _ = w.Write([]byte(`{}`))
			}))
			defer srv.Close()

			reg := NewRegistry([]Product{{Slug: "mark8ly", Services: []Service{{Name: "mark8ly", BaseURL: srv.URL + "/api/v1/platform", Secret: v.Secret}}}})
			c := NewIAMClient(reg, srv.Client(), signedHTTP(srv))
			ts, _ := strconv.ParseInt(v.Timestamp, 10, 64)
			c.now = func() time.Time { return time.Unix(ts, 0) }
			c.nonce = func() (string, error) { return v.Nonce, nil }

			var body []byte
			if v.Body != "" {
				body = []byte(v.Body)
			}
			target := strings.TrimPrefix(v.RequestTarget, "/api/v1/platform")
			op := Operator{ID: v.Operator, Capability: v.Capability, Token: "must-not-matter"}
			if _, err := c.forService(context.Background(), v.Method, "mark8ly", "mark8ly", target, body, op, nil); err != nil {
				t.Fatalf("call: %v", err)
			}
			if sig != v.Signature {
				t.Errorf("X-Platform-Signature = %q, want %q", sig, v.Signature)
			}
			if authz != "" {
				t.Errorf("hmac request was SigV4-signed: %q", authz)
			}
		})
	}
}

func TestIAMServiceNeedsNoSecret(t *testing.T) {
	load := func(env map[string]string) (*Registry, error) {
		return LoadRegistry(func(k string) string { return env[k] })
	}

	r, err := load(map[string]string{
		"FEDERATION_PRODUCTS": "mark8ly", "FEDERATION_MARK8LY_BASE_URL": "http://m", "FEDERATION_MARK8LY_AUTH": "iam",
	})
	if err != nil {
		t.Fatalf("single-service iam without SECRET: %v", err)
	}
	if p, _ := r.Get("mark8ly"); p.Services[0].Auth != AuthIAM || !r.UsesIAM() {
		t.Errorf("service = %+v, want iam", p.Services[0])
	}

	r, err = load(map[string]string{
		"FEDERATION_PRODUCTS": "mark8ly", "FEDERATION_MARK8LY_SERVICES": "platform-api,marketplace-api",
		"FEDERATION_MARK8LY_DEFAULT_SERVICE":          "marketplace-api",
		"FEDERATION_MARK8LY_PLATFORM_API_BASE_URL":    "http://p",
		"FEDERATION_MARK8LY_PLATFORM_API_AUTH":        "iam",
		"FEDERATION_MARK8LY_MARKETPLACE_API_BASE_URL": "http://m",
		"FEDERATION_MARK8LY_MARKETPLACE_API_SECRET":   "s",
	})
	if err != nil {
		t.Fatalf("multi-service iam without SECRET: %v", err)
	}
	if p, _ := r.Get("mark8ly"); p.Services[0].Auth != AuthIAM || p.Services[1].Auth != AuthHMAC {
		t.Errorf("services = %+v", p.Services)
	}

	if r, _ := load(map[string]string{"FEDERATION_PRODUCTS": "kora", "FEDERATION_KORA_BASE_URL": "http://k", "FEDERATION_KORA_SECRET": "s"}); r.UsesIAM() {
		t.Error("an hmac-only registry reports iam")
	}

	for name, env := range map[string]map[string]string{
		"hmac without SECRET":    {"FEDERATION_PRODUCTS": "mark8ly", "FEDERATION_MARK8LY_BASE_URL": "http://m", "FEDERATION_MARK8LY_AUTH": "hmac"},
		"default without SECRET": {"FEDERATION_PRODUCTS": "mark8ly", "FEDERATION_MARK8LY_BASE_URL": "http://m"},
		"iam with a SECRET":      {"FEDERATION_PRODUCTS": "mark8ly", "FEDERATION_MARK8LY_BASE_URL": "http://m", "FEDERATION_MARK8LY_AUTH": "iam", "FEDERATION_MARK8LY_SECRET": "s"},
		"unknown mode":           {"FEDERATION_PRODUCTS": "mark8ly", "FEDERATION_MARK8LY_BASE_URL": "http://m", "FEDERATION_MARK8LY_AUTH": "jwt", "FEDERATION_MARK8LY_SECRET": "s"},
		"multi iam with SECRET": {
			"FEDERATION_PRODUCTS": "mark8ly", "FEDERATION_MARK8LY_SERVICES": "platform-api",
			"FEDERATION_MARK8LY_PLATFORM_API_BASE_URL": "http://p", "FEDERATION_MARK8LY_PLATFORM_API_AUTH": "iam",
			"FEDERATION_MARK8LY_PLATFORM_API_SECRET": "s",
		},
	} {
		if _, err := load(env); err == nil {
			t.Errorf("%s: LoadRegistry succeeded, want an error", name)
		}
	}
}
