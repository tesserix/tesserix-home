package auth

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

const (
	acct        = "916521377677"
	svcRoleARN  = "arn:aws:iam::" + acct + ":role/site-intake"
	opRoleARN   = "arn:aws:iam::" + acct + ":role/console-proxy"
	svcAssumed  = "arn:aws:sts::" + acct + ":assumed-role/site-intake/session-1"
	opAssumed   = "arn:aws:sts::" + acct + ":assumed-role/console-proxy/session-2"
	validConfig = `{
	  "` + svcRoleARN + `": {"kind": "service", "capabilities": ["site-intake"], "product": "mark8ly"},
	  "` + opRoleARN + `": {"kind": "operator-proxy"}
	}`
)

func reqCtx(accountID, userArn string) string {
	return fmt.Sprintf(`{"authorizer":{"iam":{"accountId":%q,"userArn":%q}}}`, accountID, userArn)
}

func knownProducts(slug string) bool { return slug == "mark8ly" }

func mustIAM(t *testing.T, raw string) *IAMRegistry {
	t.Helper()
	r, err := ParseIAMPrincipals(raw, knownProducts)
	if err != nil {
		t.Fatalf("ParseIAMPrincipals: %v", err)
	}
	return r
}

func TestIAMConfigRejectedAtStartup(t *testing.T) {
	cases := map[string]struct{ raw, want string }{
		"malformed json":            {`{`, "IAM_PRINCIPALS"},
		"empty map":                 {`{}`, "no principals"},
		"unknown kind":              {`{"` + svcRoleARN + `":{"kind":"admin"}}`, "kind"},
		"bare role name":            {`{"site-intake":{"kind":"service","capabilities":["site-intake"]}}`, "role ARN"},
		"role with path":            {`{"arn:aws:iam::` + acct + `:role/p/x":{"kind":"service","capabilities":["site-intake"]}}`, "role ARN"},
		"unknown capability":        {`{"` + svcRoleARN + `":{"kind":"service","capabilities":["site-intak"]}}`, "site-intak"},
		"unknown product":           {`{"` + svcRoleARN + `":{"kind":"service","capabilities":["site-intake"],"product":"nope"}}`, "nope"},
		"operator-proxy has caps":   {`{"` + opRoleARN + `":{"kind":"operator-proxy","capabilities":["crm"]}}`, "capabilities"},
		"operator-proxy empty caps": {`{"` + opRoleARN + `":{"kind":"operator-proxy","capabilities":[]}}`, "capabilities"},
		"operator-proxy product":    {`{"` + opRoleARN + `":{"kind":"operator-proxy","product":"mark8ly"}}`, "product"},
		"unknown field":             {`{"` + svcRoleARN + `":{"kind":"service","capabilites":["site-intake"]}}`, "capabilites"},
		"duplicate key":             {`{"` + svcRoleARN + `":{"kind":"service","capabilities":["site-intake"]},"` + svcRoleARN + `":{"kind":"service","capabilities":["site-intake"]}}`, "duplicate"},
		"trailing data":             {`{"` + svcRoleARN + `":{"kind":"service","capabilities":["site-intake"]}} {}`, "after"},
		"blank":                     {`   `, "IAM_PRINCIPALS"},
		"service without caps":      {`{"` + svcRoleARN + `":{"kind":"service"}}`, "capabilities"},
	}
	for name, c := range cases {
		_, err := ParseIAMPrincipals(c.raw, knownProducts)
		if err == nil {
			t.Errorf("%s: accepted", name)
		} else if !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: error %q does not name %q", name, err, c.want)
		}
	}
}

func TestIAMServiceCaller(t *testing.T) {
	v := NewVerifier(nil, "")
	if err := v.SetIAM(mustIAM(t, validConfig)); err == nil {
		t.Fatal("operator-proxy configured with no Cognito verifier must be refused")
	}
	r := mustIAM(t, `{"`+svcRoleARN+`":{"kind":"service","capabilities":["site-intake"],"product":"mark8ly"}}`)
	if err := v.SetIAM(r); err != nil {
		t.Fatal(err)
	}
	p, err := v.VerifyIAM(context.Background(), reqCtx(acct, svcAssumed), "")
	if err != nil {
		t.Fatalf("VerifyIAM: %v", err)
	}
	if p.Kind != KindService || p.Subject != "iam:"+svcRoleARN || !p.Has(CapSiteIntake) || len(p.Capabilities) != 1 {
		t.Errorf("principal = %+v", p)
	}
	if got := r.ProductSubjects()[p.Subject]; got != "mark8ly" {
		t.Errorf("product scope for %s = %q", p.Subject, got)
	}
}

func TestIAMRefusals(t *testing.T) {
	v := NewVerifier(nil, "")
	_ = v.SetIAM(mustIAM(t, `{"`+svcRoleARN+`":{"kind":"service","capabilities":["site-intake"]}}`))
	cases := map[string]string{
		"missing header":           "",
		"not json":                 "garbage",
		"no authorizer":            `{}`,
		"unknown role":             reqCtx(acct, "arn:aws:sts::"+acct+":assumed-role/other/s"),
		"same name, other account": reqCtx("111122223333", "arn:aws:sts::111122223333:assumed-role/site-intake/s"),
		"accountId mismatch":       reqCtx("111122223333", svcAssumed),
		"iam user arn":             reqCtx(acct, "arn:aws:iam::"+acct+":user/site-intake"),
		"role arn not assumed":     reqCtx(acct, svcRoleARN),
		"empty session":            reqCtx(acct, "arn:aws:sts::"+acct+":assumed-role/site-intake/"),
	}
	for name, rc := range cases {
		if _, err := v.VerifyIAM(context.Background(), rc, ""); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: err = %v, want ErrInvalid", name, err)
		}
	}
}

func TestIAMOperatorProxy(t *testing.T) {
	f := newCognitoFixture(t)
	v := f.verifier(t)
	if err := v.SetIAM(mustIAM(t, validConfig)); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()

	p, err := v.VerifyIAM(ctx, reqCtx(acct, opAssumed), f.sign(t, "k1", f.key, nil))
	if err != nil {
		t.Fatalf("VerifyIAM: %v", err)
	}
	if p.Kind != KindOperator || p.Subject != "u-1" || !p.Has(CapCRM) || p.Has(CapSiteIntake) {
		t.Errorf("principal = %+v, want the token's operator", p)
	}

	// A token for a user with no capabilities: authenticated, holds nothing.
	p, err = v.VerifyIAM(ctx, reqCtx(acct, opAssumed), f.sign(t, "k1", f.key, map[string]any{"capabilities": nil}))
	if err != nil || len(p.Capabilities) != 0 {
		t.Errorf("no-capability token: %+v, %v", p, err)
	}

	other, _ := rsa.GenerateKey(rand.Reader, 2048)
	bad := map[string]string{
		"no token":       "",
		"garbage":        "not-a-jwt",
		"expired":        f.sign(t, "k1", f.key, map[string]any{"exp": time.Now().Add(-time.Minute).Unix()}),
		"forged":         f.sign(t, "k1", other, nil),
		"foreign issuer": unsignedWithIss("https://evil.example"),
	}
	for name, tok := range bad {
		if _, err := v.VerifyIAM(ctx, reqCtx(acct, opAssumed), tok); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	// The service role must not be usable to smuggle in a token's identity.
	p, err = v.VerifyIAM(ctx, reqCtx(acct, svcAssumed), f.sign(t, "k1", f.key, nil))
	if err != nil || p.Kind != KindService || p.Has(CapCRM) {
		t.Errorf("service role with a token attached: %+v, %v", p, err)
	}
}

func TestIAMOperatorProxyRejectsNonCognitoToken(t *testing.T) {
	f := newCognitoFixture(t)
	cp, _ := NewCognitoParser(context.Background(), f.issuer, cognitoClient)
	v := NewVerifier(stubParser{claims: validClaims()}, projectID, WithCognito(cp))
	_ = v.SetIAM(mustIAM(t, validConfig))
	// A valid Zitadel-issued token must not authenticate an operator-proxy call.
	if _, err := v.VerifyIAM(context.Background(), reqCtx(acct, opAssumed), unsignedWithIss("https://auth.tesserix.app")); err == nil {
		t.Fatal("a non-Cognito token was accepted for operator-proxy")
	}
}

func TestIAMPartitionMustMatch(t *testing.T) {
	cn := "arn:aws-cn:iam::" + acct + ":role/site-intake"
	v := NewVerifier(nil, "")
	if err := v.SetIAM(mustIAM(t, `{"`+cn+`":{"kind":"service","capabilities":["site-intake"]}}`)); err != nil {
		t.Fatal(err)
	}
	ok := reqCtx(acct, "arn:aws-cn:sts::"+acct+":assumed-role/site-intake/s")
	if _, err := v.VerifyIAM(context.Background(), ok, ""); err != nil {
		t.Errorf("same partition refused: %v", err)
	}
	if _, err := v.VerifyIAM(context.Background(), svcAssumedIn("aws"), ""); err == nil {
		t.Error("a role from another partition matched")
	}
}

func svcAssumedIn(partition string) string {
	return reqCtx(acct, "arn:"+partition+":sts::"+acct+":assumed-role/site-intake/s")
}
