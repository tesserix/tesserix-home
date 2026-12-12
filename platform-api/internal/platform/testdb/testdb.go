// Package testdb gives a test a real, migrated tesserix-postgres.
//
// # Why the real schema and not a hand-written fixture
//
// The substance of a module here is SQL. domain/ holds a handful of rules and
// handler/ holds parsing; everything that can be subtly wrong — a keyset
// predicate, a FILTER clause, a transaction that must not half-land — is in a
// query, and a query is only correct against the schema it will actually run
// on. A fixture written by hand agrees with whatever the author believed the
// schema was on the day they wrote it, which is precisely the belief a test is
// supposed to check.
//
// So this applies platform-api/migrations verbatim, in order, through the same
// migrate.Run production uses. Drift between a module's SQL and the real
// schema then fails a test rather than a deploy.
//
// # Credentials
//
// TESSERIX_TEST_DB_*, never the service's own TESSERIX_DB_*. A test suite that
// picks up ambient production credentials and then truncates something is a
// category of accident worth designing out — the same reasoning the pool's own
// integration tests record.
package testdb

import (
	"context"
	"fmt"
	"hash/fnv"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/tesserix/tesserix-home/platform-api/internal/platform/migrate"
	"github.com/tesserix/tesserix-home/platform-api/migrations"
)

// New returns a pool onto a freshly migrated, empty database of its own.
//
// A database per test, not a shared one with a truncate between tests: these
// tests run with -race and Go runs package tests in parallel, so a shared
// schema turns an ordering bug in the test harness into a flake in whichever
// test lost the race. Creating a database is cheap next to the cost of
// diagnosing that.
//
// Skips when TESSERIX_TEST_DB_HOST is unset, so `go test ./...` stays useful on
// a machine with no database. CI supplies one and fails if these skip there.
func New(t *testing.T) *pgxpool.Pool {
	t.Helper()
	pool := newEmpty(t, callerPackage(1))
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	if _, err := migrate.Run(ctx, pool, migrations.FS); err != nil {
		t.Fatalf("migrating: %v", err)
	}
	return pool
}

// NewEmpty is New without the migrations: an empty database of its own, for
// tests of the migrator itself.
func NewEmpty(t *testing.T) *pgxpool.Pool {
	t.Helper()
	return newEmpty(t, callerPackage(1))
}

// newEmpty takes the caller's package from New and NewEmpty, each resolving its own caller: resolved
// in here, a call through New named every database after this package, so same-named tests in
// different packages (the handlers' TestGoldenResponses) shared one and dropped it under each other.
func newEmpty(t *testing.T, pkgDir string) *pgxpool.Pool {
	t.Helper()

	host := os.Getenv("TESSERIX_TEST_DB_HOST")
	if host == "" {
		t.Skip("TESSERIX_TEST_DB_HOST is not set; skipping tests that need a database")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	admin, err := pgxpool.New(ctx, DSN(envOr("TESSERIX_TEST_DB_NAME", "postgres")))
	if err != nil {
		t.Fatalf("connecting to the test server: %v", err)
	}
	defer admin.Close()

	name := databaseName(t, pkgDir)
	// Dropped first so a crashed previous run cannot make this one fail for a
	// reason that has nothing to do with the code under test.
	if _, err := admin.Exec(ctx, `DROP DATABASE IF EXISTS "`+name+`" WITH (FORCE)`); err != nil {
		t.Fatalf("dropping %s: %v", name, err)
	}
	if _, err := admin.Exec(ctx, `CREATE DATABASE "`+name+`"`); err != nil {
		t.Fatalf("creating %s: %v", name, err)
	}

	pool, err := pgxpool.New(ctx, DSN(name))
	if err != nil {
		t.Fatalf("connecting to %s: %v", name, err)
	}
	t.Cleanup(func() {
		pool.Close()
		// Best effort. A leftover database on a test server costs nothing, and
		// failing a passing test during cleanup would be worse than the mess.
		cleanupCtx, cancelCleanup := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancelCleanup()
		if dropper, err := pgxpool.New(cleanupCtx, DSN(envOr("TESSERIX_TEST_DB_NAME", "postgres"))); err == nil {
			_, _ = dropper.Exec(cleanupCtx, `DROP DATABASE IF EXISTS "`+name+`" WITH (FORCE)`)
			dropper.Close()
		}
	})

	return pool
}

// databaseName derives a legal identifier that is unique across the WHOLE test
// binary set, not just within one package.
//
// # Why the package is part of the name
//
// It was not, and that was a real defect rather than a theoretical one: the
// name came from t.Name() alone, so two packages with a test of the same name
// resolved to the same database. `go test ./...` runs packages concurrently
// and New does a non-atomic DROP IF EXISTS followed by CREATE, so whichever
// lost got `duplicate key ... pg_database_datname_index` — a failure in a
// package the change under test had never touched.
//
// It fired for real. `TestAnUnauditableOperationDoesNotProceed` is a good name
// for the guarantee it checks, and both internal/platform/audit and
// internal/platform/write check that guarantee. Neither test is wrong. The
// helper was, and renaming one of them would have left the trap armed for the
// next module or extraction that reaches for the same obvious name.
//
// # Why a base name AND a hash
//
// The base directory name (`audit`, `repository`) is there so the database
// visible in `\l` on a debugging session says which package owns it. It is not
// enough on its own — every module has an `internal/repository`, so two of
// those would collide exactly as the tests did. The hash of the FULL package
// directory is what actually guarantees uniqueness; the base name is what
// makes it readable.
//
// # Why the characters are restricted
//
// Interpolated into DDL, where a parameter is not accepted — so it is
// restricted to characters that cannot escape an identifier rather than
// quoted and hoped for. Test names are developer-authored, but a name
// containing a quote would produce a confusing syntax error rather than an
// obvious one.
func databaseName(t *testing.T, pkgDir string) string {
	prefix := "pa_test_" + sanitiseIdentifier(filepath.Base(pkgDir)) + "_" + shortHash(pkgDir) + "_"
	name := prefix + sanitiseIdentifier(t.Name())
	// Postgres truncates identifiers at 63 bytes, which would collide two long
	// test names onto one database. Truncating from the END of the TEST NAME
	// keeps the part of a Go test name that actually distinguishes it — and
	// keeps the whole prefix, without which the cross-package collision this
	// function exists to prevent would come back for long test names only.
	if len(name) > 63 {
		name = prefix + name[len(name)-(63-len(prefix)):]
	}
	return name
}

func sanitiseIdentifier(s string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(s) {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			b.WriteRune(r)
		default:
			b.WriteByte('_')
		}
	}
	return b.String()
}

// shortHash is 8 hex digits of FNV-1a. Not cryptographic and does not need to
// be: it distinguishes a fixed, small set of package directories in one
// repository, where a collision would be visible as a test failure on the
// first run rather than as anything subtle.
func shortHash(s string) string {
	h := fnv.New32a()
	_, _ = h.Write([]byte(s))
	return fmt.Sprintf("%08x", h.Sum32())
}

// callerPackage is the directory of the file `skip` frames up — that is, the
// package whose test called New.
//
// The directory rather than the import path because runtime.Caller reports a
// file, and deriving one from the other would need the module path. The
// directory is already unique per package, which is all the hash needs.
func callerPackage(skip int) string {
	_, file, _, ok := runtime.Caller(skip + 1)
	if !ok {
		// Every database would then share one prefix, which is exactly the old
		// behaviour — degraded, but no worse, and not silent: the name says so.
		return "unknowncaller"
	}
	return filepath.Dir(file)
}

// DSN is the connection string for a database on the test server, as the test
// server's own user.
func DSN(database string) string {
	return fmt.Sprintf("postgres://%s:%s@%s:%s/%s?sslmode=%s",
		envOr("TESSERIX_TEST_DB_USER", "postgres"),
		os.Getenv("TESSERIX_TEST_DB_PASSWORD"),
		os.Getenv("TESSERIX_TEST_DB_HOST"),
		envOr("TESSERIX_TEST_DB_PORT", "5432"),
		database,
		envOr("TESSERIX_TEST_DB_SSLMODE", "disable"),
	)
}

// DSNAs is DSN for another role, for tests that log in as one they created.
func DSNAs(user, password, database string) string {
	return fmt.Sprintf("postgres://%s:%s@%s:%s/%s?sslmode=%s",
		user, password,
		os.Getenv("TESSERIX_TEST_DB_HOST"),
		envOr("TESSERIX_TEST_DB_PORT", "5432"),
		database,
		envOr("TESSERIX_TEST_DB_SSLMODE", "disable"),
	)
}

func envOr(name, fallback string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return fallback
}
