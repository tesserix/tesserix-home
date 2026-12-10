package migrate_test

import (
	"context"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/jackc/pgx/v5"

	"github.com/tesserix/tesserix-home/platform-api/internal/platform/migrate"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/testdb"
	"github.com/tesserix/tesserix-home/platform-api/migrations"
)

func versions(t *testing.T, q func(string) pgx.Rows) []int {
	t.Helper()
	rows := q(`SELECT version FROM schema_migrations ORDER BY version`)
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

	got := versions(t, func(q string) pgx.Rows { r, _ := pool.Query(ctx, q); return r })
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
	if _, err := pgx.Connect(ctx, testdb.DSNAs(role, "first-pw", db)); err == nil {
		t.Fatal("the old password still works")
	}
}
