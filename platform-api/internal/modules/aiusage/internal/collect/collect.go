// Package collect copies the gateway's request log into the console's AI ledger.
package collect

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Gateway labels this source's rows; pruning never touches another gateway's history.
const Gateway = "agentgateway-mumbai"

const (
	retention = 35 * 24 * time.Hour
	// The gateway batches its inserts, so a row can appear after a newer one.
	overlap   = 15 * time.Minute
	batchSize = 500
)

// Result is what one pass did.
type Result struct {
	Read   int   `json:"read"`
	Stored int   `json:"stored"`
	Pruned int64 `json:"pruned"`
}

// Run copies new requests from source into ledger and drops those past retention.
func Run(ctx context.Context, source, ledger *pgxpool.Pool, now time.Time) (Result, error) {
	var result Result
	cutoff := now.Add(-retention)

	var newest *time.Time
	if err := ledger.QueryRow(ctx, `SELECT max(occurred_at) FROM ai_usage_events WHERE gateway = $1`, Gateway).Scan(&newest); err != nil {
		return result, fmt.Errorf("read the watermark: %w", err)
	}
	after, afterID := cutoff, ""
	if newest != nil && newest.Add(-overlap).After(cutoff) {
		after = newest.Add(-overlap)
	}

	writer := NewWriter(ledger)
	for {
		batch, err := read(ctx, source, after, afterID)
		if err != nil {
			return result, err
		}
		for _, entry := range batch {
			result.Read++
			stored, err := writer.Write(ctx, entry)
			if err != nil {
				return result, err
			}
			if stored {
				result.Stored++
			}
		}
		if len(batch) < batchSize {
			break
		}
		last := batch[len(batch)-1]
		after, afterID = last.OccurredAt, last.SpanID
	}

	pruned, err := prune(ctx, ledger, cutoff)
	result.Pruned = pruned
	return result, err
}

func read(ctx context.Context, source *pgxpool.Pool, after time.Time, afterID string) ([]Record, error) {
	rows, err := source.Query(ctx, `
		SELECT id, COALESCE(trace_id, ''), completed_at, duration_ms, COALESCE(http_status, 0),
			COALESCE(gen_ai_provider_name, ''), COALESCE(gen_ai_request_model, ''), COALESCE(gen_ai_response_model, ''),
			COALESCE(input_tokens, 0), COALESCE(output_tokens, 0), COALESCE(cache_read_input_tokens, 0),
			cost, COALESCE(agentgateway_user, ''), attributes_json -> 'agw.ai.guardrails'
		FROM request_logs
		WHERE (completed_at, id) > ($1, $2)
			AND (gen_ai_provider_name IS NOT NULL OR gen_ai_request_model IS NOT NULL OR http_status >= 400)
		ORDER BY completed_at, id
		LIMIT $3`, after, afterID, batchSize)
	if err != nil {
		return nil, fmt.Errorf("read the gateway log: %w", err)
	}
	return pgx.CollectRows(rows, scan)
}

func scan(row pgx.CollectableRow) (Record, error) {
	record := Record{Gateway: Gateway, CostSource: CostUnpriced}
	var cost *float64
	var caller string
	var guardrails []byte
	if err := row.Scan(&record.SpanID, &record.TraceID, &record.OccurredAt, &record.LatencyMS, &record.StatusCode,
		&record.Provider, &record.RequestModel, &record.ResponseModel,
		&record.InputTokens, &record.OutputTokens, &record.CachedInputTokens,
		&cost, &caller, &guardrails); err != nil {
		return record, fmt.Errorf("scan a gateway log row: %w", err)
	}
	if cost != nil {
		record.CostUSD, record.CostSource = *cost, CostFromGateway
	}
	record.Product, record.ServiceName = attribute(caller)
	record.GuardrailAction, record.GuardrailRule = guardrail(guardrails)
	record.Outcome = outcome(record)
	record.Provider = orUnknown(record.Provider)
	record.RequestModel = orUnknown(record.RequestModel)
	return record, nil
}

// attribute maps a gateway caller alias ("<product>-<service>") to a product and service.
func attribute(caller string) (product, service string) {
	switch {
	case caller == "":
		return "unknown", ""
	case strings.HasPrefix(caller, "admin-"):
		// Per-person hashes are collapsed: the ledger does not track operators.
		return "platform", "gateway-console"
	}
	product, _, _ = strings.Cut(caller, "-")
	return product, caller
}

func guardrail(raw []byte) (action, rule string) {
	var results []struct{ Guard, Action string }
	if json.Unmarshal(raw, &results) != nil {
		return "", ""
	}
	for _, r := range results {
		switch r.Action {
		case GuardrailReject:
			return r.Action, r.Guard
		case GuardrailMask:
			action, rule = r.Action, r.Guard
		}
	}
	return action, rule
}

func outcome(r Record) string {
	switch {
	case r.GuardrailAction == GuardrailReject:
		return OutcomeGuardrailBlocked
	case r.StatusCode == 429:
		return OutcomeRateLimited
	case r.StatusCode >= 500 && r.Provider != "":
		return OutcomeProviderError
	case r.StatusCode >= 400:
		return OutcomeGatewayError
	}
	return OutcomeOK
}

func orUnknown(value string) string {
	if value == "" {
		return "unknown"
	}
	return value
}

func prune(ctx context.Context, ledger *pgxpool.Pool, cutoff time.Time) (int64, error) {
	var pruned int64
	err := pgx.BeginFunc(ctx, ledger, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `DELETE FROM ai_usage_events WHERE gateway = $1 AND occurred_at < $2`, Gateway, cutoff)
		if err != nil {
			return err
		}
		pruned = tag.RowsAffected()
		_, err = tx.Exec(ctx, `DELETE FROM ai_usage_hourly WHERE gateway = $1 AND bucket < $2`, Gateway, cutoff.Truncate(time.Hour))
		return err
	})
	if err != nil {
		return 0, fmt.Errorf("prune the ledger: %w", err)
	}
	return pruned, nil
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}
