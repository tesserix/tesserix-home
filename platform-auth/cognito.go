package auth

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/coreos/go-oidc/v3/oidc"
)

// CognitoParser verifies Cognito ACCESS tokens for the staff pool.
//
// Cognito access tokens carry no `aud`, so there is no audience check: the
// equivalent is `client_id`, which must be the console's app client. The pool's
// pre-token-generation Lambda puts `capabilities` (string array) on the token.
type CognitoParser struct {
	issuer   string
	clientID string
	verifier *oidc.IDTokenVerifier
}

// NewCognitoParser reads keys from <issuer>/.well-known/jwks.json (cached and
// refetched on an unknown kid by go-oidc). No discovery call: the JWKS path is
// fixed for Cognito, so startup needs no network.
func NewCognitoParser(ctx context.Context, issuer, clientID string) (*CognitoParser, error) {
	if issuer == "" || clientID == "" {
		return nil, errors.New("cognito issuer and console client id are both required")
	}
	// Trimmed once: token `iss` never has a trailing slash, and dispatch and the
	// verifier both compare against this value.
	issuer = strings.TrimSuffix(issuer, "/")
	keys := oidc.NewRemoteKeySet(ctx, issuer+"/.well-known/jwks.json")
	return &CognitoParser{
		issuer:   issuer,
		clientID: clientID,
		verifier: oidc.NewVerifier(issuer, keys, &oidc.Config{
			SupportedSigningAlgs: []string{oidc.RS256},
			SkipClientIDCheck:    true, // no `aud` on access tokens; client_id is checked below
			SkipExpiryCheck:      true, // reported as ErrExpired by Verifier
		}),
	}, nil
}

// Parse verifies signature and issuer, then enforces token_use and client_id.
func (p *CognitoParser) Parse(ctx context.Context, raw string) (*Claims, error) {
	token, err := p.verifier.Verify(ctx, raw)
	if err != nil {
		return nil, fmt.Errorf("%w: %s", ErrInvalid, err)
	}
	var claims map[string]json.RawMessage
	if err := token.Claims(&claims); err != nil {
		return nil, fmt.Errorf("%w: reading claims: %s", ErrInvalid, err)
	}
	if use := stringFromClaims(claims, "token_use"); use != "access" {
		return nil, fmt.Errorf("%w: token_use %q, want access", ErrInvalid, use)
	}
	clientID := stringFromClaims(claims, "client_id")
	if clientID != p.clientID {
		return nil, fmt.Errorf("%w: client_id is not the console client", ErrInvalid)
	}
	// A malformed capabilities claim yields none, like Zitadel's roles: deny, don't fail.
	var caps []string
	if v, ok := claims["capabilities"]; ok {
		_ = json.Unmarshal(v, &caps)
	}
	return &Claims{
		Subject:   token.Subject,
		ClientID:  clientID,
		Issuer:    token.Issuer,
		ExpiresAt: token.Expiry,
		Roles:     caps,
	}, nil
}

// unverifiedIssuer reads `iss` from a JWT payload WITHOUT verifying it. Only
// ever used to pick which parser verifies the token; the chosen parser then
// checks the issuer for real.
func unverifiedIssuer(raw string) string {
	parts := strings.Split(raw, ".")
	if len(parts) != 3 {
		return ""
	}
	b, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return ""
	}
	var c struct {
		Iss string `json:"iss"`
	}
	_ = json.Unmarshal(b, &c)
	return c.Iss
}
