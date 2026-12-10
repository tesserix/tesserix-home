package config

import (
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
)

func TestLoadSSMEnv(t *testing.T) {
	var gotToken, gotQuery string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotToken, gotQuery = r.Header.Get("X-Aws-Parameters-Secrets-Token"), r.URL.RawQuery
		switch r.URL.Query().Get("name") {
		case "/t/missing":
			http.Error(w, "nope", http.StatusBadRequest)
		case "/t/empty":
			_, _ = w.Write([]byte(`{"Parameter":{"Name":"x","Value":""}}`))
		default:
			_, _ = w.Write([]byte(`{"Parameter":{"Name":"x","Value":"s3cret"}}`))
		}
	}))
	defer srv.Close()
	old := ssmExtensionURL
	ssmExtensionURL = srv.URL
	defer func() { ssmExtensionURL = old }()

	t.Setenv("AWS_SESSION_TOKEN", "tok")
	t.Setenv("SSM_ENV", "SSMENV_TEST_A=/t/a, SSMENV_TEST_B=/t/b")
	t.Setenv("SSMENV_TEST_B", "already-set")
	os.Unsetenv("SSMENV_TEST_A")
	defer os.Unsetenv("SSMENV_TEST_A")

	if err := LoadSSMEnv(); err != nil {
		t.Fatal(err)
	}
	if got := os.Getenv("SSMENV_TEST_A"); got != "s3cret" {
		t.Errorf("A = %q", got)
	}
	if got := os.Getenv("SSMENV_TEST_B"); got != "already-set" {
		t.Errorf("B overwritten: %q", got)
	}
	if gotToken != "tok" || gotQuery != "withDecryption=true&name=%2Ft%2Fa" {
		t.Errorf("token %q query %q", gotToken, gotQuery)
	}

	// A stray comma is refused, as the TypeScript loader does (packages/aws-runtime).
	for _, spec := range []string{"SSMENV_TEST_C=/t/missing", "SSMENV_TEST_D=/t/empty", "garbage", "SSMENV_TEST_B=/t/b,,"} {
		t.Setenv("SSM_ENV", spec)
		if err := LoadSSMEnv(); err == nil {
			t.Errorf("%q must fail the boot", spec)
		}
	}

	t.Setenv("SSM_ENV", "")
	if err := LoadSSMEnv(); err != nil {
		t.Errorf("unset SSM_ENV must be a no-op: %v", err)
	}
}
