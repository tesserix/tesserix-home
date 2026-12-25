package config_test

import (
	"reflect"
	"strings"
	"testing"

	"github.com/tesserix/tesserix-home/platform-api/internal/platform/config"
)

// setEnv applies the given environment for one test. t.Setenv restores it
// afterwards, which is why every case here can assume a clean slate.
func setEnv(t *testing.T, kv map[string]string) {
	t.Helper()
	for _, k := range []string{
		"PORT", "APP_ENV",
		"TESSERIX_DB_HOST", "TESSERIX_DB_PORT", "TESSERIX_DB_USER",
		"TESSERIX_DB_PASSWORD", "TESSERIX_DB_NAME", "TESSERIX_DB_SSLMODE",
		"TESSERIX_DB_MAX_CONNS",
		"PLATFORM_API_AUTH_ENABLED", "ZITADEL_ISSUER", "ZITADEL_PROJECT_ID",
		"ZITADEL_CONSOLE_CLIENT_ID", "COGNITO_ISSUER", "COGNITO_CONSOLE_CLIENT_ID",
		"IAM_PRINCIPALS", "OPERATOR_TOKEN_HEADER", "PRODUCT_SCOPE_PRODUCTS", "PRODUCT_SCOPE_MARK8LY_SUBJECTS",
		"PLATFORM_API_CLUSTER_READ_ENABLED", "PLATFORM_API_CLUSTER_API_SERVER",
		"PLATFORM_API_CLUSTER_TOKEN_PATH", "PLATFORM_API_CLUSTER_CA_PATH",
		"PLATFORM_API_CLUSTER_NAMESPACE_PATH",
	} {
		t.Setenv(k, "")
	}
	for k, v := range kv {
		t.Setenv(k, v)
	}
}

// validEnv is a complete, loadable environment.
//
// It carries the Zitadel variables because authentication is required by
// default since #269 — a "valid environment" that omitted them would be one
// this service refuses to start on, which is not what the name promises. The
// tests that are ABOUT the auth variables set or clear them explicitly.
func validEnv() map[string]string {
	return map[string]string{
		"TESSERIX_DB_HOST":     "10.0.0.1",
		"TESSERIX_DB_USER":     "platform_api",
		"TESSERIX_DB_PASSWORD": "hunter2",
		"ZITADEL_ISSUER":       "https://auth.tesserix.app",
		"ZITADEL_PROJECT_ID":   "386377618200461939",
	}
}

// The console's client id is read, and its ABSENCE is loadable.
//
// Both halves matter, and they pull in opposite directions. It must be read,
// or every operator stays recorded as a service (#450). It must not be
// required, or an attribution setting becomes a boot dependency and a missing
// audit label takes the API down — see auth.Config.ConsoleClientID. It also
// lands in tesserix-k8s in a separate, earlier PR, so this build has to run
// both before and after that.
func TestConsoleClientIDIsReadButOptional(t *testing.T) {
	env := validEnv()
	env["ZITADEL_CONSOLE_CLIENT_ID"] = "386382971877196703"
	setEnv(t, env)

	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.Auth.ConsoleClientID != "386382971877196703" {
		t.Errorf("console client id = %q, want the console's application id", cfg.Auth.ConsoleClientID)
	}

	setEnv(t, validEnv())
	cfg, err = config.Load()
	if err != nil {
		t.Fatalf("an unset console client id must still load: %v", err)
	}
	if cfg.Auth.ConsoleClientID != "" {
		t.Errorf("console client id = %q, want empty", cfg.Auth.ConsoleClientID)
	}
}

func TestLoadAppliesDefaults(t *testing.T) {
	setEnv(t, validEnv())

	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.Port != "8080" {
		t.Errorf("want port 8080, got %s", cfg.Port)
	}
	if cfg.Database.SSLMode != "require" {
		t.Errorf("sslmode must default to require, got %q", cfg.Database.SSLMode)
	}
	// Must match the console's fallback. The estate's database is
	// tesserix_admin; defaulting to "tesserix" points local development at a
	// database that does not exist.
	if cfg.Database.Name != "tesserix_admin" {
		t.Errorf("want the estate's database tesserix_admin, got %q", cfg.Database.Name)
	}
	// ADR-003 D2a: the pool constraint is measured. A default that quietly
	// grew would undo the argument the modular monolith was chosen on.
	if cfg.Database.MaxConns != 2 {
		t.Errorf("want the console's max of 2, got %d", cfg.Database.MaxConns)
	}
	if cfg.Database.MinConns != 0 {
		t.Errorf("an idle service must hold no connections, got min %d", cfg.Database.MinConns)
	}
}

// Booting without credentials turns a startup failure into an intermittent
// runtime one, so each missing variable must be named.
func TestLoadFailsLoudlyOnMissingCredentials(t *testing.T) {
	cases := []struct {
		name    string
		unset   string
		wantVar string
	}{
		{"no host", "TESSERIX_DB_HOST", "TESSERIX_DB_HOST"},
		{"no user", "TESSERIX_DB_USER", "TESSERIX_DB_USER"},
		{"no password", "TESSERIX_DB_PASSWORD", "TESSERIX_DB_PASSWORD"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := validEnv()
			delete(e, tc.unset)
			setEnv(t, e)

			_, err := config.Load()
			if err == nil {
				t.Fatal("want an error when a credential is missing")
			}
			if !strings.Contains(err.Error(), tc.wantVar) {
				t.Errorf("error must name %s, got %q", tc.wantVar, err)
			}
		})
	}
}

func TestLoadReportsEveryMissingVariableAtOnce(t *testing.T) {
	setEnv(t, nil)

	_, err := config.Load()
	if err == nil {
		t.Fatal("want an error")
	}
	// One restart per missing variable is a miserable way to configure a
	// service.
	for _, want := range []string{"TESSERIX_DB_HOST", "TESSERIX_DB_USER", "TESSERIX_DB_PASSWORD"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error must list %s; got %q", want, err)
		}
	}
}

func TestMaxConnsOverrideIsValidated(t *testing.T) {
	for _, bad := range []string{"0", "-1", "two", "2.5"} {
		t.Run(bad, func(t *testing.T) {
			e := validEnv()
			e["TESSERIX_DB_MAX_CONNS"] = bad
			setEnv(t, e)

			if _, err := config.Load(); err == nil {
				t.Errorf("want an error for TESSERIX_DB_MAX_CONNS=%q", bad)
			}
		})
	}
}

func TestMaxConnsOverrideIsApplied(t *testing.T) {
	e := validEnv()
	e["TESSERIX_DB_MAX_CONNS"] = "6"
	setEnv(t, e)

	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.Database.MaxConns != 6 {
		t.Errorf("want 6, got %d", cfg.Database.MaxConns)
	}
}

// The startup log prints the database config. If String() ever includes the
// password, the credential reaches Cloud Logging and this test is the only
// thing standing between the two.
func TestDatabaseStringRedactsThePassword(t *testing.T) {
	setEnv(t, validEnv())
	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}

	if strings.Contains(cfg.Database.String(), "hunter2") {
		t.Fatalf("password leaked into String(): %s", cfg.Database.String())
	}
	// Still useful, or nobody will log it and the redaction is moot.
	if !strings.Contains(cfg.Database.String(), "10.0.0.1") {
		t.Errorf("String() should still identify the host: %s", cfg.Database.String())
	}
}

func TestDSNCarriesThePassword(t *testing.T) {
	setEnv(t, validEnv())
	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}

	// The counterpart to the redaction test: DSN is the one place the secret
	// legitimately appears, and it must never be logged.
	if !strings.Contains(cfg.Database.DSN(), "password=hunter2") {
		t.Errorf("DSN must carry the password: %s", cfg.Database.DSN())
	}
}

func TestAuthIsEnabledByDefault(t *testing.T) {
	// The flip #269 was waiting for. While the service composed no modules
	// this defaulted to DISABLED, on the stated grounds that the deployed
	// chart supplied no ZITADEL_* variables and there was nothing to protect.
	// The tickets module is the event that made both halves untrue —
	// tesserix-k8s#446 supplied the variables, and there is now something to
	// protect.
	setEnv(t, validEnv())

	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}

	if !cfg.Auth.Enabled {
		t.Error("auth must default to enabled now that a module is served")
	}
}

// Turning it off is still possible and no longer opens onto anything: a
// service serving a domain module without a verifier is refused at wiring time
// by httpx.RegisterModule, which names this variable in its panic.
func TestAuthCanStillBeTurnedOffExplicitly(t *testing.T) {
	e := validEnv()
	e["PLATFORM_API_AUTH_ENABLED"] = "false"
	setEnv(t, e)

	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.Auth.Enabled {
		t.Error("an explicit false must be honoured by config; the router is what refuses it")
	}
}

// The Zitadel variables are missing far more often than they are wrong, and
// they are now required by default — so a deployment missing both them and a
// database credential must be told everything at once rather than over two
// rollouts.
func TestEveryMissingVariableIsNamedTogetherAcrossBothGroups(t *testing.T) {
	setEnv(t, map[string]string{"TESSERIX_DB_HOST": "localhost", "TESSERIX_DB_USER": "u"})

	_, err := config.Load()
	if err == nil {
		t.Fatal("Load must fail")
	}
	for _, want := range []string{"ZITADEL_ISSUER", "ZITADEL_PROJECT_ID", "TESSERIX_DB_PASSWORD"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error must name %s; got %q", want, err)
		}
	}
}

func TestAuthRequiresItsConfigurationWhenEnabled(t *testing.T) {
	cases := []struct {
		name    string
		extra   map[string]string
		wantVar string
	}{
		{"no issuer", map[string]string{"ZITADEL_ISSUER": ""}, "ZITADEL_ISSUER"},
		{"no project", map[string]string{"ZITADEL_PROJECT_ID": ""}, "ZITADEL_PROJECT_ID"},
		{"neither", map[string]string{"ZITADEL_ISSUER": "", "ZITADEL_PROJECT_ID": ""}, "ZITADEL_ISSUER"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := validEnv()
			for k, v := range tc.extra {
				if v == "" {
					delete(e, k)
					continue
				}
				e[k] = v
			}
			setEnv(t, e)

			_, err := config.Load()
			if err == nil {
				t.Fatal("enabling auth without its configuration must fail at startup")
			}
			if !strings.Contains(err.Error(), tc.wantVar) {
				t.Errorf("error must name %s, got %q", tc.wantVar, err)
			}
		})
	}
}

func TestAuthLoadsWhenFullyConfigured(t *testing.T) {
	e := validEnv()
	e["PLATFORM_API_AUTH_ENABLED"] = "true"
	setEnv(t, e)

	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}

	if !cfg.Auth.Enabled || cfg.Auth.ProjectID != "386377618200461939" {
		t.Errorf("auth not loaded: %+v", cfg.Auth)
	}
}

// Only the exact string "false" disables it.
//
// The asymmetry is deliberate and it changed direction with the default. When
// the flag was opt-in, a typo left authentication OFF — the safe side of a
// mistake then, because nothing was being protected. Now that it is opt-out, a
// typo must leave it ON: "flase", "0" and "no" are all attempts to turn it off
// that this service declines to guess at, and guessing wrong would serve a
// domain module unauthenticated.
func TestOnlyAnExactFalseDisablesAuth(t *testing.T) {
	for _, v := range []string{"flase", "0", "no", "False", "FALSE", "off", ""} {
		e := validEnv()
		e["PLATFORM_API_AUTH_ENABLED"] = v
		setEnv(t, e)

		cfg, err := config.Load()
		if err != nil {
			t.Fatalf("PLATFORM_API_AUTH_ENABLED=%q: %v", v, err)
		}
		if !cfg.Auth.Enabled {
			t.Errorf("PLATFORM_API_AUTH_ENABLED=%q must not disable auth", v)
		}
	}
}

// The modules for the cut console pages are gone, so their config is too: a
// minimal environment loads, and Config carries no block only they read.
func TestLoadNeedsNoConfigForRemovedModules(t *testing.T) {
	setEnv(t, validEnv())
	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	for _, f := range []string{"FeatureFlags", "ClusterRead", "Repos"} {
		if _, ok := reflect.TypeOf(cfg).FieldByName(f); ok {
			t.Errorf("Config still has %s", f)
		}
	}
}

// On AWS only Cognito is configured: no ZITADEL_* variables may be required.
func TestCognitoOnlyNeedsNoZitadelVariables(t *testing.T) {
	e := validEnv()
	delete(e, "ZITADEL_ISSUER")
	delete(e, "ZITADEL_PROJECT_ID")
	e["COGNITO_ISSUER"] = "https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_abc"
	e["COGNITO_CONSOLE_CLIENT_ID"] = "console-client"
	setEnv(t, e)

	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.Auth.CognitoIssuer != e["COGNITO_ISSUER"] || cfg.Auth.CognitoClientID != "console-client" {
		t.Errorf("cognito config not read: %+v", cfg.Auth)
	}
}

func TestCognitoIssuerWithoutClientIDIsRefused(t *testing.T) {
	e := validEnv()
	e["COGNITO_ISSUER"] = "https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_abc"
	setEnv(t, e)

	_, err := config.Load()
	if err == nil || !strings.Contains(err.Error(), "COGNITO_CONSOLE_CLIENT_ID") {
		t.Fatalf("err = %v, want it to name COGNITO_CONSOLE_CLIENT_ID", err)
	}
}

const iamSvcRole = "arn:aws:iam::916521377677:role/site-intake"

func TestIAMPrincipalsUnsetLeavesTheBearerPathAlone(t *testing.T) {
	setEnv(t, validEnv())
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Auth.IAM != nil {
		t.Fatal("IAM must be off when IAM_PRINCIPALS is unset")
	}
}

func TestIAMPrincipalsLoadScopesTheServiceToItsProduct(t *testing.T) {
	e := validEnv()
	e["PRODUCT_SCOPE_PRODUCTS"] = "mark8ly"
	e["PRODUCT_SCOPE_MARK8LY_SUBJECTS"] = "sub-1"
	e["IAM_PRINCIPALS"] = `{"` + iamSvcRole + `":{"kind":"service","capabilities":["site-intake"],"product":"mark8ly"}}`
	e["OPERATOR_TOKEN_HEADER"] = "x-op"
	setEnv(t, e)
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if slug, ok := cfg.ProductScope.ProductFor("iam:" + iamSvcRole); !ok || slug != "mark8ly" {
		t.Errorf("scope = %q, %v", slug, ok)
	}
	if cfg.Auth.IAM == nil || cfg.Auth.IAM.OperatorTokenHeader != "x-op" {
		t.Errorf("IAM = %+v", cfg.Auth.IAM)
	}
}

func TestAProductScopedOnlyByItsIAMRolesLoads(t *testing.T) {
	e := validEnv()
	e["PRODUCT_SCOPE_PRODUCTS"] = "mark8ly"
	e["IAM_PRINCIPALS"] = `{"` + iamSvcRole + `":{"kind":"service","capabilities":["product-support"],"product":"mark8ly"}}`
	setEnv(t, e)
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if slug, ok := cfg.ProductScope.ProductFor("iam:" + iamSvcRole); !ok || slug != "mark8ly" {
		t.Errorf("scope = %q, %v", slug, ok)
	}
}

func TestADeclaredProductWithNoSubjectAnywhereIsRefused(t *testing.T) {
	e := validEnv()
	e["PRODUCT_SCOPE_PRODUCTS"] = "mark8ly"
	setEnv(t, e)
	if _, err := config.Load(); err == nil || !strings.Contains(err.Error(), "PRODUCT_SCOPE_MARK8LY_SUBJECTS") {
		t.Fatalf("err = %v, want it to name PRODUCT_SCOPE_MARK8LY_SUBJECTS", err)
	}
}

func TestIAMPrincipalsRefusedAtStartup(t *testing.T) {
	for name, raw := range map[string]string{
		"malformed":       `{`,
		"blank":           "   ",
		"unknown product": `{"` + iamSvcRole + `":{"kind":"service","capabilities":["site-intake"],"product":"mark8ly"}}`,
	} {
		e := validEnv()
		e["IAM_PRINCIPALS"] = raw
		setEnv(t, e)
		if _, err := config.Load(); err == nil || !strings.Contains(err.Error(), "IAM_PRINCIPALS") {
			t.Errorf("%s: err = %v", name, err)
		}
	}
}

func TestLoadJobNeedsOnlyTheDatabase(t *testing.T) {
	setEnv(t, map[string]string{
		"TESSERIX_DB_HOST":     "10.0.0.1",
		"TESSERIX_DB_USER":     "tesserix_app",
		"TESSERIX_DB_PASSWORD": "hunter2",
	})

	db, err := config.LoadJob()
	if err != nil {
		t.Fatalf("LoadJob: %v", err)
	}
	if db.Host != "10.0.0.1" || db.Name != "tesserix_admin" || db.SSLMode != "require" {
		t.Fatalf("database = %s", db)
	}
}

func TestLoadJobNamesEveryMissingVariable(t *testing.T) {
	setEnv(t, nil)

	_, err := config.LoadJob()
	if err == nil {
		t.Fatal("LoadJob accepted an empty environment")
	}
	for _, name := range []string{"TESSERIX_DB_HOST", "TESSERIX_DB_USER", "TESSERIX_DB_PASSWORD"} {
		if !strings.Contains(err.Error(), name) {
			t.Errorf("error %q does not name %s", err, name)
		}
	}
}
