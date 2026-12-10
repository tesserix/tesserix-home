package main

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/tesserix/tesserix-home/platform-api/internal/platform/testdb"
	"github.com/tesserix/tesserix-home/platform-api/migrations"
)

// The bootstrap path end to end against the test server, with the admin secret
// served by a fake in place of Secrets Manager.
func TestBootstrapThenMigrateWithAnInjectedSecret(t *testing.T) {
	if os.Getenv("TESSERIX_TEST_DB_HOST") == "" {
		t.Skip("TESSERIX_TEST_DB_HOST is not set; skipping tests that need a database")
	}
	ctx := context.Background()
	const db, role = "cmd_migrate_db", "cmd_migrate_app"
	t.Cleanup(func() {
		c, err := pgx.Connect(ctx, testdb.DSN("postgres"))
		if err != nil {
			return
		}
		defer c.Close(ctx)
		_, _ = c.Exec(ctx, `DROP DATABASE IF EXISTS `+db+` WITH (FORCE)`)
		_, _ = c.Exec(ctx, `DROP ROLE IF EXISTS `+role)
	})

	secret, _ := json.Marshal(map[string]string{
		"username": envOr("TESSERIX_TEST_DB_USER", "postgres"),
		"password": os.Getenv("TESSERIX_TEST_DB_PASSWORD"),
	})
	env := map[string]string{
		"TESSERIX_DB_HOST":     os.Getenv("TESSERIX_TEST_DB_HOST"),
		"TESSERIX_DB_PORT":     envOr("TESSERIX_TEST_DB_PORT", "5432"),
		"TESSERIX_DB_NAME":     db,
		"TESSERIX_DB_USER":     role,
		"TESSERIX_DB_PASSWORD": "app-pw",
		"TESSERIX_DB_SSLMODE":  envOr("TESSERIX_TEST_DB_SSLMODE", "disable"),
		"BOOTSTRAP":            "1",
		"ADMIN_SECRET_ARN":     "arn:fake",
	}
	var asked string
	get := func(_ context.Context, arn string) (string, error) { asked = arn; return string(secret), nil }

	applied, err := execute(ctx, func(k string) string { return env[k] }, get, migrations.FS)
	if err != nil {
		t.Fatal(err)
	}
	if asked != "arn:fake" || len(applied) == 0 {
		t.Fatalf("asked %q, applied %v", asked, applied)
	}

	// Without BOOTSTRAP the secret is never read, and a rerun applies nothing.
	delete(env, "BOOTSTRAP")
	noSecret := func(context.Context, string) (string, error) {
		t.Fatal("secret read without BOOTSTRAP")
		return "", nil
	}
	applied, err = execute(ctx, func(k string) string { return env[k] }, noSecret, migrations.FS)
	if err != nil || len(applied) != 0 {
		t.Fatalf("rerun: %v, %v", applied, err)
	}
}

func TestMissingEnvironmentIsNamed(t *testing.T) {
	_, err := execute(context.Background(), func(k string) string {
		if k == "BOOTSTRAP" {
			return "1"
		}
		return ""
	}, nil, migrations.FS)
	if err == nil {
		t.Fatal("expected an error")
	}
	for _, name := range []string{"TESSERIX_DB_HOST", "TESSERIX_DB_USER", "TESSERIX_DB_PASSWORD", "ADMIN_SECRET_ARN"} {
		if !strings.Contains(err.Error(), name) {
			t.Errorf("%q not named in %q", name, err)
		}
	}
}

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}
