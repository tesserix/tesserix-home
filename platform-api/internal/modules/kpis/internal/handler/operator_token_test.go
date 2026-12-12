package handler_test

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/go-jose/go-jose/v4"
	"github.com/go-jose/go-jose/v4/jwt"
	authcore "github.com/tesserix/tesserix-home/platform-auth"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/kpis"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/federation"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/httpx"
)

// The console's Cognito access token arrives on x-operator-token (IAM caller
// identity) and leaves on the federated call to an iam service unchanged —
// mark8ly authorises on that token, not on anything platform-api asserts.
func TestOperatorTokenReachesFederationFromTheRequest(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	jwks := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(jose.JSONWebKeySet{Keys: []jose.JSONWebKey{
			{Key: &key.PublicKey, KeyID: "k1", Algorithm: "RS256", Use: "sig"}}})
	}))
	t.Cleanup(jwks.Close)
	signer, err := jose.NewSigner(jose.SigningKey{Algorithm: jose.RS256, Key: key},
		(&jose.SignerOptions{}).WithType("JWT").WithHeader("kid", "k1"))
	if err != nil {
		t.Fatal(err)
	}
	token, err := jwt.Signed(signer).Claims(map[string]any{
		"iss": jwks.URL, "sub": "staff-1", "token_use": "access", "client_id": "console",
		"exp": time.Now().Add(time.Hour).Unix(), "capabilities": []string{"platform"},
	}).Serialize()
	if err != nil {
		t.Fatal(err)
	}

	cp, err := authcore.NewCognitoParser(context.Background(), jwks.URL, "console")
	if err != nil {
		t.Fatal(err)
	}
	verifier := authcore.NewVerifier(nil, "", authcore.WithCognito(cp))
	const acct = "916521377677"
	reg, err := auth.ParseIAMPrincipals(`{"arn:aws:iam::`+acct+`:role/console-proxy":{"kind":"operator-proxy"}}`,
		func(string) bool { return false })
	if err != nil {
		t.Fatal(err)
	}
	if err := verifier.SetIAM(reg); err != nil {
		t.Fatal(err)
	}

	var forwarded string
	product := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded = r.Header.Get("x-operator-token")
		_, _ = w.Write([]byte(`{"data":{"users_active":1}}`))
	}))
	t.Cleanup(product.Close)
	// The product's own client stands in for the SigV4 one: signing is
	// federation's concern, and this test is about the token's path.
	fed := federation.NewIAMClient(federation.NewRegistry([]federation.Product{
		{Slug: productSlug, Services: []federation.Service{{Name: productSlug, BaseURL: product.URL, Auth: federation.AuthIAM}}}}),
		product.Client(), product.Client())

	mux := http.NewServeMux()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	httpx.RegisterModule(mux, verifier, "kpis", func(m *http.ServeMux) {
		kpis.Register(m, kpis.Config{Fed: fed, Slugs: []string{productSlug}, Verifier: verifier, Log: log})
	})

	req := httptest.NewRequest(http.MethodGet, "/v1/kpis?source="+productSlug, nil)
	req.Header.Set(auth.RequestContextHeader,
		`{"authorizer":{"iam":{"accountId":"`+acct+`","userArn":"arn:aws:sts::`+acct+`:assumed-role/console-proxy/s"}}}`)
	req.Header.Set("x-operator-token", token)
	rec := httptest.NewRecorder()
	httpx.WithMiddleware(mux).ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}
	if forwarded != token {
		t.Errorf("forwarded x-operator-token = %q, want the incoming token", forwarded)
	}
}
