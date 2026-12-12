package auth

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/go-jose/go-jose/v4"
	"github.com/go-jose/go-jose/v4/jwt"
	authcore "github.com/tesserix/tesserix-home/platform-auth"
)

// cognitoPool is a real signed-token fixture: an httptest JWKS plus a signer.
type cognitoPool struct {
	issuer string
	key    *rsa.PrivateKey
}

func newCognitoPool(t *testing.T) *cognitoPool {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/.well-known/jwks.json", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(jose.JSONWebKeySet{Keys: []jose.JSONWebKey{
			{Key: &key.PublicKey, KeyID: "k1", Algorithm: "RS256", Use: "sig"}}})
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return &cognitoPool{issuer: srv.URL, key: key}
}

func (p *cognitoPool) token(t *testing.T, caps []string) string {
	t.Helper()
	signer, err := jose.NewSigner(jose.SigningKey{Algorithm: jose.RS256, Key: p.key},
		(&jose.SignerOptions{}).WithType("JWT").WithHeader("kid", "k1"))
	if err != nil {
		t.Fatal(err)
	}
	claims := map[string]any{
		"iss": p.issuer, "sub": "staff-1", "token_use": "access", "client_id": "console",
		"exp": time.Now().Add(time.Hour).Unix(), "capabilities": caps,
	}
	raw, err := jwt.Signed(signer).Claims(claims).Serialize()
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func operatorVerifier(t *testing.T, p *cognitoPool) *Verifier {
	t.Helper()
	cp, err := authcore.NewCognitoParser(context.Background(), p.issuer, "console")
	if err != nil {
		t.Fatal(err)
	}
	v := authcore.NewVerifier(nil, "", authcore.WithCognito(cp))
	reg, err := ParseIAMPrincipals(`{"`+opRole+`":{"kind":"operator-proxy"}}`, func(string) bool { return false })
	if err != nil {
		t.Fatal(err)
	}
	reg.OperatorTokenHeader = "x-operator-token"
	if err := v.SetIAM(reg); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestOperatorProxyActsAsTheTokensOperator(t *testing.T) {
	pool := newCognitoPool(t)
	var got *Principal
	inner := http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { got, _ = FromContext(r.Context()) })
	h := Authenticate(operatorVerifier(t, pool), discard(), inner)

	tok := pool.token(t, []string{"read", "crm"})
	rec := iamRequest(h, callerCtx("console-proxy"), map[string]string{"x-operator-token": tok})
	if rec.Code != 200 || got == nil {
		t.Fatalf("code %d, principal %+v", rec.Code, got)
	}
	if got.OperatorToken != tok {
		t.Error("the verified operator token is not on the principal")
	}
	if got.Kind != KindOperator || got.Subject != "staff-1" || !got.Has(CapCRM) || got.Has(CapBilling) {
		t.Errorf("principal = %+v", got)
	}
}

func TestOperatorProxyTokenWithNoCapabilitiesIsForbidden(t *testing.T) {
	pool := newCognitoPool(t)
	h := Authenticate(operatorVerifier(t, pool), discard(), RequireCapability(CapCRM, discard(), okHandler()))
	rec := iamRequest(h, callerCtx("console-proxy"), map[string]string{"x-operator-token": pool.token(t, nil)})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("code %d, want 403", rec.Code)
	}
}
