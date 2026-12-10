package auth

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	authcore "github.com/tesserix/tesserix-home/platform-auth"
)

const (
	iamAcct = "916521377677"
	svcRole = "arn:aws:iam::" + iamAcct + ":role/site-intake"
	opRole  = "arn:aws:iam::" + iamAcct + ":role/console-proxy"
)

func iamVerifier(t *testing.T) *Verifier {
	t.Helper()
	cp, err := authcore.NewCognitoParser(context.Background(), "https://cognito.invalid/pool", "client")
	if err != nil {
		t.Fatal(err)
	}
	v := authcore.NewVerifier(nil, "", authcore.WithCognito(cp))
	reg, err := ParseIAMPrincipals(`{"`+svcRole+`":{"kind":"service","capabilities":["site-intake"]},"`+opRole+`":{"kind":"operator-proxy"}}`,
		func(string) bool { return false })
	if err != nil {
		t.Fatal(err)
	}
	reg.OperatorTokenHeader = "x-operator-token"
	if err := v.SetIAM(reg); err != nil {
		t.Fatal(err)
	}
	return v
}

func iamRequest(h http.Handler, rc string, hdr map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, "/x", nil)
	if rc != "" {
		req.Header.Set(RequestContextHeader, rc)
	}
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func callerCtx(role string) string {
	return `{"authorizer":{"iam":{"accountId":"` + iamAcct + `","userArn":"arn:aws:sts::` + iamAcct + `:assumed-role/` + role + `/s"}}}`
}

func TestIAMServiceRoleGetsItsConfiguredCapabilities(t *testing.T) {
	var got *Principal
	inner := http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { got, _ = FromContext(r.Context()) })
	h := Authenticate(iamVerifier(t), discard(), RequireCapability(CapSiteIntake, discard(), inner))
	if rec := iamRequest(h, callerCtx("site-intake"), nil); rec.Code != 200 || got == nil || got.Kind != KindService {
		t.Fatalf("code %d, principal %+v", rec.Code, got)
	}
	// An Authorization header is ignored once IAM identity is on.
	if rec := iamRequest(h, "", map[string]string{"Authorization": "Bearer " + jwtShaped}); rec.Code != 401 {
		t.Errorf("bearer with no request context = %d, want 401", rec.Code)
	}
}

func TestIAMRefusals401(t *testing.T) {
	h := Authenticate(iamVerifier(t), discard(), okHandler())
	for name, c := range map[string]struct {
		rc  string
		hdr map[string]string
	}{
		"missing header":            {"", nil},
		"unparsable":                {"nope", nil},
		"unknown role":              {callerCtx("other"), nil},
		"operator-proxy no token":   {callerCtx("console-proxy"), nil},
		"operator-proxy bad token":  {callerCtx("console-proxy"), map[string]string{"x-operator-token": "a.b.c"}},
		"operator-proxy not a jwt":  {callerCtx("console-proxy"), map[string]string{"x-operator-token": "x"}},
		"token in the wrong header": {callerCtx("console-proxy"), map[string]string{"Authorization": "Bearer a.b.c"}},
	} {
		if rec := iamRequest(h, c.rc, c.hdr); rec.Code != 401 {
			t.Errorf("%s: %d, want 401", name, rec.Code)
		}
	}
}
