package capcheck

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/tesserix/tesserix-home/platform-api/internal/platform/testdb"
)

var now = time.Date(2027, 3, 15, 12, 0, 0, 0, time.UTC)

const actor = "yes-hospital-api-production"

func setup(t *testing.T, capUSD any) *pgxpool.Pool {
	t.Helper()
	pool := testdb.New(t)
	exec(t, pool, `UPDATE billing_apps SET gateway_actor = $1, ai_cap_usd = $2 WHERE id = 'yes-hospital'`, actor, capUSD)
	return pool
}

func exec(t *testing.T, pool *pgxpool.Pool, sql string, args ...any) {
	t.Helper()
	if _, err := pool.Exec(context.Background(), sql, args...); err != nil {
		t.Fatalf("exec: %v", err)
	}
}

var span int

func spend(t *testing.T, pool *pgxpool.Pool, service string, usd float64, at time.Time) {
	t.Helper()
	span++
	exec(t, pool, `INSERT INTO ai_usage_events (span_id, trace_id, occurred_at, gateway, product, provider, request_model,
		cost_usd, cost_source, status_code, outcome, service_name)
		VALUES ($1, '', $2, 'g', 'yes', 'p', 'm', $3, 'gateway', 200, 'ok', $4)`,
		fmt.Sprintf("%s-%d", t.Name(), span), at, usd, service)
}

type recorder struct {
	values []string
	err    error
}

func (r *recorder) put(_ context.Context, value string) error {
	r.values = append(r.values, value)
	return r.err
}

func count(t *testing.T, pool *pgxpool.Pool, sql string, args ...any) int {
	t.Helper()
	var n int
	if err := pool.QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		t.Fatalf("count: %v", err)
	}
	return n
}

func TestCutsAnAppAtItsCap(t *testing.T) {
	pool := setup(t, 10)
	spend(t, pool, actor, 6, now.Add(-24*time.Hour))
	spend(t, pool, actor, 4, now.Add(-time.Hour))
	var rec recorder

	cut, err := EnforceCaps(context.Background(), pool, rec.put, now)
	if err != nil {
		t.Fatal(err)
	}
	if len(cut) != 1 || cut[0] != "yes-hospital" {
		t.Fatalf("cut = %v", cut)
	}
	var who, reason string
	if err := pool.QueryRow(context.Background(),
		`SELECT actor, reason FROM billing_switches WHERE app_id = 'yes-hospital' AND restored_at IS NULL`).Scan(&who, &reason); err != nil {
		t.Fatal(err)
	}
	if who != "system:ai-cap" || reason != "monthly AI cap of $10.00 reached" {
		t.Errorf("row = %q, %q", who, reason)
	}
	if n := count(t, pool, `SELECT count(*) FROM console_audit_log WHERE actor = 'system:ai-cap'
		AND action = 'billing.switch.apply' AND target = 'billing/yes-hospital'`); n != 1 {
		t.Errorf("audit rows = %d", n)
	}
	if len(rec.values) != 1 || rec.values[0] != `["`+actor+`"]` {
		t.Errorf("put = %v", rec.values)
	}
}

func TestOnlyThisMonthCounts(t *testing.T) {
	pool := setup(t, 10)
	spend(t, pool, actor, 9.99, now.Add(-time.Hour))
	spend(t, pool, actor, 50, time.Date(2027, 2, 28, 23, 0, 0, 0, time.UTC))
	var rec recorder

	if cut, err := EnforceCaps(context.Background(), pool, rec.put, now); err != nil || len(cut) != 0 {
		t.Fatalf("cut = %v, err = %v", cut, err)
	}
	if n := count(t, pool, `SELECT count(*) FROM billing_switches`); n != 0 {
		t.Errorf("switch rows = %d", n)
	}
}

func TestAnAppAlreadyCutIsNotCutTwice(t *testing.T) {
	pool := setup(t, 10)
	spend(t, pool, actor, 12, now.Add(-time.Hour))
	exec(t, pool, `INSERT INTO billing_switches (app_id, switch, actor, reason) VALUES ('yes-hospital', 'cut-ai', 'sub-1', 'cut by hand earlier')`)
	var rec recorder

	if cut, err := EnforceCaps(context.Background(), pool, rec.put, now); err != nil || len(cut) != 0 {
		t.Fatalf("cut = %v, err = %v", cut, err)
	}
	if n := count(t, pool, `SELECT count(*) FROM billing_switches`); n != 1 {
		t.Errorf("switch rows = %d", n)
	}
	if len(rec.values) != 1 || rec.values[0] != `["`+actor+`"]` {
		t.Errorf("put = %v", rec.values)
	}
}

func TestAllowOverCapHoldsForItsMonthOnly(t *testing.T) {
	for _, tc := range []struct {
		month string
		cut   bool
	}{{"2027-03", false}, {"2027-02", true}} {
		t.Run(tc.month, func(t *testing.T) {
			pool := setup(t, 10)
			spend(t, pool, actor, 12, now.Add(-time.Hour))
			exec(t, pool, `INSERT INTO billing_switches (app_id, switch, actor, reason, restored_at, restored_by, restore_reason, over_cap_month)
				VALUES ('yes-hospital', 'cut-ai', 'sub-1', 'over the cap today', now(), 'sub-1', 'client paid for more', $1)`, tc.month)
			var rec recorder

			cut, err := EnforceCaps(context.Background(), pool, rec.put, now)
			if err != nil {
				t.Fatal(err)
			}
			if (len(cut) == 1) != tc.cut {
				t.Errorf("cut = %v, want cut %v", cut, tc.cut)
			}
		})
	}
}

func TestAppsWithoutACapOrCallerAreIgnored(t *testing.T) {
	pool := setup(t, nil)
	exec(t, pool, `UPDATE billing_apps SET ai_cap_usd = 1 WHERE id = 'tesserix-cms'`) // no gateway_actor
	spend(t, pool, actor, 500, now.Add(-time.Hour))
	var rec recorder

	if cut, err := EnforceCaps(context.Background(), pool, rec.put, now); err != nil || len(cut) != 0 {
		t.Fatalf("cut = %v, err = %v", cut, err)
	}
}

func TestAFailedWriteRollsTheCutsBack(t *testing.T) {
	pool := setup(t, 10)
	spend(t, pool, actor, 12, now.Add(-time.Hour))
	rec := recorder{err: errors.New("ThrottlingException")}

	if _, err := EnforceCaps(context.Background(), pool, rec.put, now); err == nil {
		t.Fatal("want the put error")
	}
	if n := count(t, pool, `SELECT count(*) FROM billing_switches`); n != 0 {
		t.Errorf("switch rows = %d", n)
	}
	if n := count(t, pool, `SELECT count(*) FROM console_audit_log WHERE actor = 'system:ai-cap'`); n != 0 {
		t.Errorf("audit rows = %d", n)
	}
}

// The console's Cut AI and Restore take the same lock, so two writers can't leave the list missing a cut.
func TestWaitsForTheDenylistLock(t *testing.T) {
	pool := setup(t, 10)
	spend(t, pool, actor, 12, now.Add(-time.Hour))
	holder, err := pool.Begin(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer holder.Rollback(context.Background())
	if _, err := holder.Exec(context.Background(), `SELECT pg_advisory_xact_lock(hashtext('billing_switches_denylist'))`); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	var rec recorder

	if _, err := EnforceCaps(ctx, pool, rec.put, now); err == nil {
		t.Fatal("ran while another writer held the denylist lock")
	}
	if len(rec.values) != 0 {
		t.Errorf("put = %v", rec.values)
	}
}
