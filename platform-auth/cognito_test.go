package auth

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/go-jose/go-jose/v4"
	"github.com/go-jose/go-jose/v4/jwt"
)

const cognitoClient = "console-client"

type cognitoFixture struct {
	srv    *httptest.Server
	issuer string
	key    *rsa.PrivateKey
}

func newCognitoFixture(t *testing.T) *cognitoFixture {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	f := &cognitoFixture{key: key}
	mux := http.NewServeMux()
	mux.HandleFunc("/.well-known/jwks.json", func(w http.ResponseWriter, _ *http.Request) {
		jwk := jose.JSONWebKey{Key: &key.PublicKey, KeyID: "k1", Algorithm: "RS256", Use: "sig"}
		_ = json.NewEncoder(w).Encode(jose.JSONWebKeySet{Keys: []jose.JSONWebKey{jwk}})
	})
	f.srv = httptest.NewServer(mux)
	t.Cleanup(f.srv.Close)
	f.issuer = f.srv.URL
	return f
}

// sign mints a token; overrides replace or add claims, a nil value deletes one.
func (f *cognitoFixture) sign(t *testing.T, kid string, key *rsa.PrivateKey, overrides map[string]any) string {
	t.Helper()
	claims := map[string]any{
		"iss": f.issuer, "sub": "u-1", "token_use": "access", "client_id": cognitoClient,
		"exp": time.Now().Add(time.Hour).Unix(), "iat": time.Now().Unix(),
		"capabilities": []string{"read", "crm", "not-a-capability"},
	}
	for k, v := range overrides {
		if v == nil {
			delete(claims, k)
		} else {
			claims[k] = v
		}
	}
	opts := (&jose.SignerOptions{}).WithType("JWT").WithHeader("kid", kid)
	signer, err := jose.NewSigner(jose.SigningKey{Algorithm: jose.RS256, Key: key}, opts)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := jwt.Signed(signer).Claims(claims).Serialize()
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func (f *cognitoFixture) verifier(t *testing.T) *Verifier {
	t.Helper()
	p, err := NewCognitoParser(context.Background(), f.issuer, cognitoClient)
	if err != nil {
		t.Fatal(err)
	}
	return NewVerifier(nil, "", WithCognito(p))
}

func TestCognitoValidAccessToken(t *testing.T) {
	f := newCognitoFixture(t)
	p, err := f.verifier(t).Verify(context.Background(), f.sign(t, "k1", f.key, nil))
	if err != nil {
		t.Fatalf("Verify: %v", err)
	}
	if p.Subject != "u-1" || p.Kind != KindOperator {
		t.Errorf("principal = %+v", p)
	}
	if len(p.Capabilities) != 2 || !p.Has("read") || !p.Has("crm") {
		t.Errorf("capabilities = %v, want read+crm with the unknown one dropped", p.Capabilities)
	}
}

func TestCognitoMissingCapabilitiesIsEmptyNotError(t *testing.T) {
	f := newCognitoFixture(t)
	p, err := f.verifier(t).Verify(context.Background(), f.sign(t, "k1", f.key, map[string]any{"capabilities": nil}))
	if err != nil {
		t.Fatalf("Verify: %v", err)
	}
	if len(p.Capabilities) != 0 {
		t.Errorf("capabilities = %v, want none", p.Capabilities)
	}
}

func TestCognitoRejects(t *testing.T) {
	f := newCognitoFixture(t)
	other, _ := rsa.GenerateKey(rand.Reader, 2048)
	cases := map[string]string{
		"id token":     f.sign(t, "k1", f.key, map[string]any{"token_use": "id"}),
		"wrong client": f.sign(t, "k1", f.key, map[string]any{"client_id": "someone-else"}),
		"wrong issuer": f.sign(t, "k1", f.key, map[string]any{"iss": "https://evil.example"}),
		"unknown kid":  f.sign(t, "nope", f.key, nil),
		"foreign key":  f.sign(t, "k1", other, nil),
		"no token_use": f.sign(t, "k1", f.key, map[string]any{"token_use": nil}),
		"no exp":       f.sign(t, "k1", f.key, map[string]any{"exp": nil}),
	}
	for name, tok := range cases {
		if _, err := f.verifier(t).Verify(context.Background(), tok); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: err = %v, want ErrInvalid", name, err)
		}
	}
	exp := f.sign(t, "k1", f.key, map[string]any{"exp": time.Now().Add(-time.Minute).Unix()})
	if _, err := f.verifier(t).Verify(context.Background(), exp); !errors.Is(err, ErrExpired) {
		t.Errorf("expired: err = %v, want ErrExpired", err)
	}
}

// Dispatch: a Zitadel-shaped issuer goes to the Zitadel parser, the Cognito
// issuer to the Cognito one, anything else is refused.
func TestDispatchByIssuer(t *testing.T) {
	f := newCognitoFixture(t)
	cp, _ := NewCognitoParser(context.Background(), f.issuer, cognitoClient)
	v := NewVerifier(stubParser{claims: validClaims()}, projectID, WithConsoleClientID(consoleClientID), WithCognito(cp))

	if _, err := v.Verify(context.Background(), f.sign(t, "k1", f.key, nil)); err != nil {
		t.Errorf("cognito token: %v", err)
	}
	if _, err := v.Verify(context.Background(), unsignedWithIss("https://auth.tesserix.app")); err != nil {
		t.Errorf("zitadel token: %v", err)
	}

	cognitoOnly := f.verifier(t)
	if _, err := cognitoOnly.Verify(context.Background(), unsignedWithIss("https://auth.tesserix.app")); !errors.Is(err, ErrInvalid) {
		t.Errorf("cognito-only must refuse other issuers, got %v", err)
	}
}

func unsignedWithIss(iss string) string {
	b, _ := json.Marshal(map[string]string{"iss": iss})
	return "e30." + base64.RawURLEncoding.EncodeToString(b) + ".sig"
}

func TestConfigCognitoOnly(t *testing.T) {
	cfg := Config{Enabled: true, CognitoIssuer: "https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_x", CognitoClientID: "c"}
	if err := cfg.Validate(); err != nil {
		t.Fatalf("cognito-only must validate without ZITADEL_*: %v", err)
	}
	v, err := NewVerifierFromConfig(context.Background(), cfg)
	if err != nil || v == nil {
		t.Fatalf("NewVerifierFromConfig = %v, %v", v, err)
	}
	if v.parser != nil {
		t.Error("no zitadel parser expected")
	}
	if err := (Config{Enabled: true, CognitoIssuer: "https://x"}).Validate(); err == nil {
		t.Error("cognito issuer without client id must fail")
	}
	if err := (Config{Enabled: true}).Validate(); err == nil {
		t.Error("nothing configured must fail")
	}
}

// The parser's own issuer check, without the dispatcher in front of it.
func TestCognitoParserChecksIssuerItself(t *testing.T) {
	f := newCognitoFixture(t)
	p, _ := NewCognitoParser(context.Background(), f.issuer, cognitoClient)
	tok := f.sign(t, "k1", f.key, map[string]any{"iss": "https://evil.example"})
	if _, err := p.Parse(context.Background(), tok); !errors.Is(err, ErrInvalid) {
		t.Errorf("err = %v, want ErrInvalid", err)
	}
}

func TestCognitoRejectsAlgConfusion(t *testing.T) {
	f := newCognitoFixture(t)
	v := f.verifier(t)
	enc := func(m map[string]any) string {
		b, _ := json.Marshal(m)
		return base64.RawURLEncoding.EncodeToString(b)
	}
	payload := enc(map[string]any{
		"iss": f.issuer, "sub": "u-1", "token_use": "access", "client_id": cognitoClient,
		"exp": time.Now().Add(time.Hour).Unix(), "capabilities": []string{"read"},
	})
	none := enc(map[string]any{"alg": "none", "typ": "JWT", "kid": "k1"}) + "." + payload + "."
	// HS256 keyed with the public key's bytes (the classic downgrade).
	pub := x509.MarshalPKCS1PublicKey(&f.key.PublicKey)
	hs, err := jose.NewSigner(jose.SigningKey{Algorithm: jose.HS256, Key: pub}, (&jose.SignerOptions{}).WithHeader("kid", "k1"))
	if err != nil {
		t.Fatal(err)
	}
	hsTok, err := jwt.Signed(hs).Claims(map[string]any{
		"iss": f.issuer, "sub": "u-1", "token_use": "access", "client_id": cognitoClient,
		"exp": time.Now().Add(time.Hour).Unix(), "capabilities": []string{"read"},
	}).Serialize()
	if err != nil {
		t.Fatal(err)
	}
	for name, tok := range map[string]string{"alg none": none, "HS256 with public key": hsTok} {
		if _, err := v.Verify(context.Background(), tok); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: err = %v, want ErrInvalid", name, err)
		}
	}
}

func TestCognitoIssuerWithTrailingSlash(t *testing.T) {
	f := newCognitoFixture(t)
	p, err := NewCognitoParser(context.Background(), f.issuer+"/", cognitoClient)
	if err != nil {
		t.Fatal(err)
	}
	v := NewVerifier(nil, "", WithCognito(p))
	if _, err := v.Verify(context.Background(), f.sign(t, "k1", f.key, nil)); err != nil {
		t.Errorf("Verify: %v", err)
	}
}
