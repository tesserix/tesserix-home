// Package migrate applies the platform's SQL migrations and bootstraps the
// database they run in.
//
// Run is a port of the retired apps/web/scripts/db-migrate.mjs and must keep
// producing the same schema_migrations ledger: the GKE database is copied to
// AWS later and this runner has to continue from the rows it already holds.
// So, deliberately identical: the table and its columns, a version that is the
// leading integer of NNNN_name.sql, strict numeric order, one transaction per
// file, and no row for a file that failed.
package migrate

import (
	"context"
	"fmt"
	"io/fs"
	"regexp"
	"sort"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var filePattern = regexp.MustCompile(`^(\d{4})_(.+)\.sql$`)

type file struct {
	version  int
	name     string
	filename string
}

// advisoryLockKey serialises concurrent Run calls (two Lambda invocations, a
// CLI beside a Lambda). Fixed: every runner of this ledger must agree on it.
const advisoryLockKey = 7_265_706_001

type options struct{ statement, lock time.Duration }

// Option adjusts Run. Production uses the defaults; tests shorten them.
type Option func(*options)

// WithTimeouts overrides the statement and lock timeouts.
func WithTimeouts(statement, lock time.Duration) Option {
	return func(o *options) { o.statement, o.lock = statement, lock }
}

// Run applies every migration in fsys (at its root) that schema_migrations
// does not list yet, and returns the filenames it applied. It stops at the
// first failure; earlier files stay applied.
func Run(ctx context.Context, db *pgxpool.Pool, fsys fs.FS, opts ...Option) ([]string, error) {
	// statement_timeout matches the retired db-migrate.mjs (60s); lock_timeout
	// is new, so a migration queued behind a long transaction fails fast.
	o := options{statement: 60 * time.Second, lock: 10 * time.Second}
	for _, opt := range opts {
		opt(&o)
	}
	files, err := list(fsys)
	if err != nil {
		return nil, err
	}

	// One connection throughout: BEGIN/COMMIT below are plain statements, and
	// the files carry BEGIN/COMMIT of their own, so they must share a session.
	conn, err := db.Acquire(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Release()

	// Session-level lock, taken before anything is read so a second runner
	// waits and then finds the ledger complete.
	if _, err := conn.Exec(ctx, `SELECT pg_advisory_lock($1)`, advisoryLockKey); err != nil {
		return nil, fmt.Errorf("taking the migration lock: %w", err)
	}
	// The connection returns to the pool, so undo everything session-scoped.
	defer func() {
		c := context.WithoutCancel(ctx)
		_, _ = conn.Exec(c, `RESET statement_timeout`)
		_, _ = conn.Exec(c, `RESET lock_timeout`)
		_, _ = conn.Exec(c, `SELECT pg_advisory_unlock($1)`, advisoryLockKey)
	}()
	if _, err := conn.Exec(ctx, fmt.Sprintf(`SET statement_timeout = %d; SET lock_timeout = %d`,
		o.statement.Milliseconds(), o.lock.Milliseconds())); err != nil {
		return nil, err
	}

	if _, err := conn.Exec(ctx, `CREATE TABLE IF NOT EXISTS schema_migrations (
		version    integer      PRIMARY KEY,
		name       text         NOT NULL,
		applied_at timestamptz  NOT NULL DEFAULT now()
	)`); err != nil {
		return nil, fmt.Errorf("creating schema_migrations: %w", err)
	}

	rows, err := conn.Query(ctx, `SELECT version FROM schema_migrations`)
	if err != nil {
		return nil, err
	}
	done := map[int]bool{}
	for rows.Next() {
		var v int
		if err := rows.Scan(&v); err != nil {
			rows.Close()
			return nil, err
		}
		done[v] = true
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	applied := []string{}
	for _, f := range files {
		if done[f.version] {
			continue
		}
		if err := apply(ctx, conn.Conn(), fsys, f); err != nil {
			return applied, fmt.Errorf("applying %s: %w", f.filename, err)
		}
		applied = append(applied, f.filename)
	}
	return applied, nil
}

func apply(ctx context.Context, conn *pgx.Conn, fsys fs.FS, f file) error {
	body, err := fs.ReadFile(fsys, f.filename)
	if err != nil {
		return err
	}
	if _, err := conn.Exec(ctx, "BEGIN"); err != nil {
		return err
	}
	// Exec without arguments uses the simple protocol, so a file with many
	// statements (and its own BEGIN/COMMIT) runs as written.
	_, err = conn.Exec(ctx, string(body))
	if err == nil {
		_, err = conn.Exec(ctx, `INSERT INTO schema_migrations (version, name) VALUES ($1, $2)`, f.version, f.name)
	}
	if err == nil {
		_, err = conn.Exec(ctx, "COMMIT")
	}
	if err != nil {
		// Fresh context: the caller's may be what just expired.
		_, _ = conn.Exec(context.WithoutCancel(ctx), "ROLLBACK")
	}
	return err
}

// list returns the migrations in numeric version order. Anything else in the
// directory (a README, a swapfile, a .sql.bak) is not a migration.
func list(fsys fs.FS) ([]file, error) {
	entries, err := fs.ReadDir(fsys, ".")
	if err != nil {
		return nil, err
	}
	var files []file
	for _, e := range entries {
		m := filePattern.FindStringSubmatch(e.Name())
		if m == nil || e.IsDir() {
			continue
		}
		v, _ := strconv.Atoi(m[1])
		files = append(files, file{version: v, name: m[2], filename: e.Name()})
	}
	if len(files) == 0 {
		return nil, fmt.Errorf("no migrations found")
	}
	sort.Slice(files, func(i, j int) bool { return files[i].version < files[j].version })
	return files, nil
}
