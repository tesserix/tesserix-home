package collect_test

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/aiusage/internal/collect"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/testdb"
)

var now = time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)

// The columns of agentgateway v1.8.1's request_logs that the collector reads.
// One database holds both sides: testdb names a database per test.
func stores(t *testing.T) (gw, ledger *pgxpool.Pool) {
	t.Helper()
	pool := testdb.New(t)
	exec(t, pool, `CREATE TABLE request_logs (
		id TEXT PRIMARY KEY, started_at TIMESTAMPTZ NOT NULL, completed_at TIMESTAMPTZ NOT NULL,
		duration_ms BIGINT NOT NULL, trace_id TEXT, http_status INTEGER,
		gen_ai_provider_name TEXT, gen_ai_request_model TEXT, gen_ai_response_model TEXT,
		input_tokens BIGINT, output_tokens BIGINT, cache_read_input_tokens BIGINT,
		cost DOUBLE PRECISION, agentgateway_user TEXT, attributes_json JSONB NOT NULL)`)
	return pool, pool
}

func exec(t *testing.T, pool *pgxpool.Pool, sql string, args ...any) {
	t.Helper()
	if _, err := pool.Exec(context.Background(), sql, args...); err != nil {
		t.Fatalf("exec: %v", err)
	}
}

type row struct {
	id, user, provider, model, attributes string
	status                                int
	cost                                  *float64
	at                                    time.Time
}

func logRow(t *testing.T, gw *pgxpool.Pool, mutate func(*row)) {
	t.Helper()
	cost := 0.25
	r := row{id: "a", user: "roamie-api-production", provider: "gcp.vertex_ai", model: "gemini",
		attributes: `{}`, status: 200, cost: &cost, at: now.Add(-time.Hour)}
	if mutate != nil {
		mutate(&r)
	}
	exec(t, gw, `INSERT INTO request_logs VALUES ($1,$2,$2,850,'trace',$3,NULLIF($4,''),NULLIF($5,''),NULL,100,20,40,$6,$7,$8)`,
		r.id, r.at, r.status, r.provider, r.model, r.cost, r.user, r.attributes)
}

func run(t *testing.T, gw, ledger *pgxpool.Pool) collect.Result {
	t.Helper()
	res, err := collect.Run(context.Background(), gw, ledger, now)
	if err != nil {
		t.Fatalf("collect: %v", err)
	}
	return res
}

func count(t *testing.T, pool *pgxpool.Pool, sql string) (n int) {
	t.Helper()
	if err := pool.QueryRow(context.Background(), sql).Scan(&n); err != nil {
		t.Fatalf("count: %v", err)
	}
	return n
}

func TestRunCopiesARequestOnceWithItsCallerAndCost(t *testing.T) {
	gw, ledger := stores(t)
	logRow(t, gw, nil)

	if got := run(t, gw, ledger).Stored; got != 1 {
		t.Fatalf("stored = %d, want 1", got)
	}
	if got := run(t, gw, ledger).Stored; got != 0 {
		t.Fatalf("second run stored = %d, want 0", got)
	}

	var product, service, source, outcome, gateway string
	var cost float64
	var input, cached int64
	var latency int
	err := ledger.QueryRow(context.Background(), `SELECT product, service_name, cost_source, outcome, gateway,
		cost_usd, input_tokens, cached_input_tokens, latency_ms FROM ai_usage_events WHERE span_id = 'a'`).
		Scan(&product, &service, &source, &outcome, &gateway, &cost, &input, &cached, &latency)
	if err != nil {
		t.Fatal(err)
	}
	got := fmt.Sprint(product, service, source, outcome, gateway, cost, input, cached, latency)
	want := fmt.Sprint("roamie", "roamie-api-production", "gateway", "ok", collect.Gateway, 0.25, 100, 40, 850)
	if got != want {
		t.Fatalf("event = %s, want %s", got, want)
	}
	if n := count(t, ledger, `SELECT requests FROM ai_usage_hourly`); n != 1 {
		t.Fatalf("hourly requests = %d, want 1", n)
	}
}

func TestRunNamesTheOutcomeOfEachRequest(t *testing.T) {
	gw, ledger := stores(t)
	cases := []struct {
		id, attributes, provider, outcome, action string
		status                                    int
	}{
		{"limited", `{}`, "bedrock", "rate_limited", "", 429},
		{"blocked", `{"agw.ai.guardrails":[{"phase":"request","guard":"regex","action":"reject"}]}`, "bedrock", "guardrail_blocked", "reject", 403},
		{"masked", `{"agw.ai.guardrails":[{"phase":"response","guard":"regex","action":"mask"}]}`, "bedrock", "ok", "mask", 200},
		{"upstream", `{}`, "bedrock", "provider_error", "", 503},
		{"refused", `{}`, "", "gateway_error", "", 400},
	}
	for _, c := range cases {
		logRow(t, gw, func(r *row) { r.id, r.attributes, r.provider, r.status = c.id, c.attributes, c.provider, c.status })
	}
	run(t, gw, ledger)

	for _, c := range cases {
		var outcome, action string
		if err := ledger.QueryRow(context.Background(),
			`SELECT outcome, COALESCE(guardrail_action,'') FROM ai_usage_events WHERE span_id=$1`, c.id).
			Scan(&outcome, &action); err != nil {
			t.Fatalf("%s: %v", c.id, err)
		}
		if outcome != c.outcome || action != c.action {
			t.Errorf("%s = %s/%q, want %s/%q", c.id, outcome, action, c.outcome, c.action)
		}
	}
}

func TestRunLeavesAnUnpricedRequestUnpricedAndSkipsNonModelTraffic(t *testing.T) {
	gw, ledger := stores(t)
	logRow(t, gw, func(r *row) { r.cost = nil })
	logRow(t, gw, func(r *row) { r.id, r.provider, r.model, r.cost = "preflight", "", "", nil })
	run(t, gw, ledger)

	if n := count(t, ledger, `SELECT count(*) FROM ai_usage_events`); n != 1 {
		t.Fatalf("events = %d, want 1", n)
	}
	if n := count(t, ledger, `SELECT count(*) FROM ai_usage_events WHERE cost_source='unpriced'`); n != 1 {
		t.Fatal("a request with no cost and no catalog rate must be unpriced")
	}
}

func TestRunAttributesConsoleTrafficToThePlatform(t *testing.T) {
	gw, ledger := stores(t)
	logRow(t, gw, func(r *row) { r.user = "admin-0123456789abcdef0123" })
	logRow(t, gw, func(r *row) { r.id, r.user = "anon", "" })
	run(t, gw, ledger)

	if n := count(t, ledger, `SELECT count(*) FROM ai_usage_events WHERE span_id='a' AND product='platform' AND service_name='gateway-console'`); n != 1 {
		t.Fatal("console traffic must not be stored under a per-person identifier")
	}
	if n := count(t, ledger, `SELECT count(*) FROM ai_usage_events WHERE span_id='anon' AND product='unknown' AND service_name IS NULL`); n != 1 {
		t.Fatal("an unidentified caller must be unknown")
	}
}

func TestRunKeepsThirtyFiveDaysAndLeavesOtherLedgersAlone(t *testing.T) {
	gw, ledger := stores(t)
	logRow(t, gw, func(r *row) { r.id, r.at = "old", now.Add(-36*24*time.Hour) })
	logRow(t, gw, func(r *row) { r.id, r.at = "kept", now.Add(-34*24*time.Hour) })
	run(t, gw, ledger)
	exec(t, ledger, `INSERT INTO ai_usage_events (span_id, trace_id, occurred_at, gateway, product, provider, request_model, cost_source, status_code, outcome)
		VALUES ('history', '', $1, 'ai-gateway-prod', 'kora', 'p', 'm', 'unpriced', 200, 'ok')`, now.Add(-90*24*time.Hour))
	exec(t, gw, `DELETE FROM request_logs`)

	if _, err := collect.Run(context.Background(), gw, ledger, now.Add(2*24*time.Hour)); err != nil {
		t.Fatal(err)
	}
	if n := count(t, ledger, `SELECT count(*) FROM ai_usage_events WHERE span_id IN ('old','kept')`); n != 0 {
		t.Fatalf("expired events = %d, want 0", n)
	}
	if n := count(t, ledger, `SELECT count(*) FROM ai_usage_hourly`); n != 0 {
		t.Fatalf("expired buckets = %d, want 0", n)
	}
	if n := count(t, ledger, `SELECT count(*) FROM ai_usage_events WHERE span_id='history'`); n != 1 {
		t.Fatal("another gateway's history must be retained")
	}
}

func TestRunReadsEveryBatch(t *testing.T) {
	gw, ledger := stores(t)
	exec(t, gw, `INSERT INTO request_logs (id, started_at, completed_at, duration_ms, gen_ai_request_model, http_status, attributes_json)
		SELECT n::text, $1, $1, 1, 'm', 200, '{}' FROM generate_series(1, 1201) n`, now.Add(-time.Hour))

	if got := run(t, gw, ledger).Stored; got != 1201 {
		t.Fatalf("stored = %d, want 1201", got)
	}
}
