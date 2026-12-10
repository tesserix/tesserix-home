package migrate_test

import (
	"context"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/tesserix/tesserix-home/platform-api/internal/platform/migrate"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/testdb"
	"github.com/tesserix/tesserix-home/platform-api/migrations"
)

func versions(t *testing.T, pool *pgxpool.Pool) []int {
	t.Helper()
	rows, err := pool.Query(context.Background(), `SELECT version FROM schema_migrations ORDER BY version`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []int
	for rows.Next() {
		var v int
		if err := rows.Scan(&v); err != nil {
			t.Fatal(err)
		}
		out = append(out, v)
	}
	return out
}

func TestRunAppliesEverythingInOrderThenNothing(t *testing.T) {
	ctx := context.Background()
	pool := testdb.NewEmpty(t)

	applied, err := migrate.Run(ctx, pool, migrations.FS)
	if err != nil {
		t.Fatal(err)
	}
	if len(applied) == 0 || applied[0] != "0001_init.sql" {
		t.Fatalf("applied = %v", applied)
	}
	for i := 1; i < len(applied); i++ {
		if applied[i] <= applied[i-1] {
			t.Fatalf("out of order: %v", applied)
		}
	}

	var n int
	var name string
	if err := pool.QueryRow(ctx, `SELECT count(*), min(name) FILTER (WHERE version = 1) FROM schema_migrations`).Scan(&n, &name); err != nil {
		t.Fatal(err)
	}
	if n != len(applied) || name != "init" {
		t.Fatalf("ledger: %d rows (want %d), name of 1 = %q", n, len(applied), name)
	}

	again, err := migrate.Run(ctx, pool, migrations.FS)
	if err != nil {
		t.Fatal(err)
	}
	if len(again) != 0 {
		t.Fatalf("second run applied %v", again)
	}
}

func TestABrokenMigrationStopsTheRunAndLeavesNoRow(t *testing.T) {
	ctx := context.Background()
	pool := testdb.NewEmpty(t)
	fsys := fstest.MapFS{
		"0001_a.sql":      {Data: []byte(`CREATE TABLE a (id int);`)},
		"0002_broken.sql": {Data: []byte(`BEGIN; CREATE TABLE b (id int); SELECT nope FROM nowhere; COMMIT;`)},
		"0003_c.sql":      {Data: []byte(`CREATE TABLE c (id int);`)},
		"README.md":       {Data: []byte(`not a migration`)},
	}

	applied, err := migrate.Run(ctx, pool, fsys)
	if err == nil || !strings.Contains(err.Error(), "0002_broken.sql") {
		t.Fatalf("err = %v", err)
	}
	if len(applied) != 1 || applied[0] != "0001_a.sql" {
		t.Fatalf("applied = %v", applied)
	}

	got := versions(t, pool)
	if len(got) != 1 || got[0] != 1 {
		t.Fatalf("ledger = %v", got)
	}
	var exists bool
	_ = pool.QueryRow(ctx, `SELECT to_regclass('b') IS NOT NULL OR to_regclass('c') IS NOT NULL`).Scan(&exists)
	if exists {
		t.Fatal("the failed migration (or a later one) left tables behind")
	}
}

func TestNoMigrationsIsAnError(t *testing.T) {
	pool := testdb.NewEmpty(t)
	if _, err := migrate.Run(context.Background(), pool, fstest.MapFS{}); err == nil {
		t.Fatal("an empty migration set must fail, not pass silently")
	}
}

func TestBootstrapIsIdempotentAndTheRoleCanUseTheSchema(t *testing.T) {
	ctx := context.Background()
	role := "app_" + strings.ToLower(t.Name()[len(t.Name())-6:]) + "_r"
	db := "bs_" + role
	admin, err := pgx.Connect(ctx, testdb.DSN("postgres"))
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	t.Cleanup(func() {
		c, err := pgx.Connect(ctx, testdb.DSN("postgres"))
		if err != nil {
			return
		}
		defer c.Close(ctx)
		_, _ = c.Exec(ctx, `DROP DATABASE IF EXISTS `+pgx.Identifier{db}.Sanitize()+` WITH (FORCE)`)
		_, _ = c.Exec(ctx, `DROP ROLE IF EXISTS `+pgx.Identifier{role}.Sanitize())
	})

	if err := migrate.Bootstrap(ctx, admin, db, role, "first-pw"); err != nil {
		t.Fatalf("first bootstrap: %v", err)
	}
	if err := migrate.Bootstrap(ctx, admin, db, role, "second-pw"); err != nil {
		t.Fatalf("second bootstrap: %v", err)
	}

	// The rotated password is the one that works, and the role can migrate.
	app, err := pgx.Connect(ctx, testdb.DSNAs(role, "second-pw", db))
	if err != nil {
		t.Fatalf("app login: %v", err)
	}
	defer app.Close(ctx)
	if _, err := app.Exec(ctx, `CREATE TABLE smoke (id int); INSERT INTO smoke VALUES (1)`); err != nil {
		t.Fatalf("app cannot create in the schema: %v", err)
	}
	if old, err := pgx.Connect(ctx, testdb.DSNAs(role, "first-pw", db)); err == nil {
		old.Close(ctx)
		t.Fatal("the old password still works")
	}
}

func TestAMigrationPastTheStatementTimeoutFailsWithoutALedgerRow(t *testing.T) {
	ctx := context.Background()
	pool := testdb.NewEmpty(t)
	fsys := fstest.MapFS{
		"0001_a.sql":    {Data: []byte(`CREATE TABLE a (id int);`)},
		"0002_slow.sql": {Data: []byte(`SELECT pg_sleep(5); CREATE TABLE slow (id int);`)},
	}
	start := time.Now()
	applied, err := migrate.Run(ctx, pool, fsys, migrate.WithTimeouts(300*time.Millisecond, time.Second))
	if err == nil || !strings.Contains(err.Error(), "0002_slow.sql") {
		t.Fatalf("err = %v", err)
	}
	if time.Since(start) > 4*time.Second {
		t.Fatal("the timeout did not cut the migration short")
	}
	if len(applied) != 1 {
		t.Fatalf("applied = %v", applied)
	}
	if got := versions(t, pool); len(got) != 1 || got[0] != 1 {
		t.Fatalf("ledger = %v", got)
	}
	// The pool connection must not keep the shortened timeout.
	var st string
	if err := pool.QueryRow(ctx, `SHOW statement_timeout`).Scan(&st); err != nil || st != "0" {
		t.Fatalf("statement_timeout leaked: %q, %v", st, err)
	}
}

func TestConcurrentRunsApplyEachMigrationOnce(t *testing.T) {
	ctx := context.Background()
	pool := testdb.NewEmpty(t)
	type res struct {
		applied []string
		err     error
	}
	out := make(chan res, 2)
	for i := 0; i < 2; i++ {
		go func() {
			a, err := migrate.Run(ctx, pool, migrations.FS)
			out <- res{a, err}
		}()
	}
	total := 0
	for i := 0; i < 2; i++ {
		r := <-out
		if r.err != nil {
			t.Fatal(r.err)
		}
		total += len(r.applied)
	}
	if want := len(versions(t, pool)); total != want {
		t.Fatalf("applied %d across both runs, ledger holds %d", total, want)
	}
}

func TestBootstrapWorksForANonSuperuserAdmin(t *testing.T) {
	ctx := context.Background()
	const adm, role, db = "bs_nonsuper_admin", "bs_nonsuper_app", "bs_nonsuper_db"
	root, err := pgx.Connect(ctx, testdb.DSN("postgres"))
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close(ctx)
	drop := func() {
		_, _ = root.Exec(ctx, `DROP DATABASE IF EXISTS `+db+` WITH (FORCE)`)
		_, _ = root.Exec(ctx, `DROP ROLE IF EXISTS `+role)
		_, _ = root.Exec(ctx, `DROP ROLE IF EXISTS `+adm)
	}
	drop()
	t.Cleanup(drop)
	if _, err := root.Exec(ctx, `CREATE ROLE `+adm+` LOGIN CREATEROLE CREATEDB PASSWORD 'adm-pw'`); err != nil {
		t.Fatal(err)
	}
	admin, err := pgx.Connect(ctx, testdb.DSNAs(adm, "adm-pw", "postgres"))
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)

	for _, pw := range []string{"one", "two"} {
		if err := migrate.Bootstrap(ctx, admin, db, role, pw); err != nil {
			t.Fatalf("bootstrap as a non-superuser: %v", err)
		}
	}
	app, err := pgx.Connect(ctx, testdb.DSNAs(role, "two", db))
	if err != nil {
		t.Fatal(err)
	}
	defer app.Close(ctx)
	if _, err := app.Exec(ctx, `CREATE TABLE t (id int)`); err != nil {
		t.Fatal(err)
	}
}
