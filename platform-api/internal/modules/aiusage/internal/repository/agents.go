package repository

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/aiusage/internal/domain"
)

// Agents joins registered agents to usage by caller ID; callers with no registration are listed too.
func (r *Repository) Agents(ctx context.Context, since time.Time, f Filter) ([]domain.AgentRow, error) {
	args := []any{since}
	events := f.clauses(&args)
	args = append(args, f.Product)
	query := fmt.Sprintf(`
		WITH usage AS (
			SELECT e.product, COALESCE(a.name, e.service_name, 'unknown') AS name,
				COUNT(*) AS requests,
				SUM(e.input_tokens + e.output_tokens)::bigint AS tokens,
				SUM(e.cost_usd)::float8 AS cost,
				COUNT(*) FILTER (WHERE e.cost_source = 'unpriced') AS unpriced,
				MAX(e.occurred_at) AS last_seen
			FROM (SELECT * FROM ai_usage_events WHERE occurred_at >= $1%s) e
			LEFT JOIN ai_agents a ON a.product = e.product AND a.name IN (e.service_name, e.service_name || '-agent')
			GROUP BY 1, 2
		)
		SELECT COALESCE(a.product, u.product), COALESCE(a.name, u.name),
			COALESCE(a.id, ''), COALESCE(a.version, ''), COALESCE(a.title, ''), COALESCE(a.model, ''), COALESCE(a.release_state, ''),
			a.name IS NOT NULL,
			COALESCE(u.requests, 0), COALESCE(u.tokens, 0), COALESCE(u.cost, 0), COALESCE(u.unpriced, 0), u.last_seen
		FROM ai_agents a
		FULL JOIN usage u ON u.product = a.product AND u.name = a.name
		WHERE $%d IN ('', COALESCE(a.product, u.product))
		ORDER BY 11 DESC, 9 DESC, 2`, events, len(args))

	rows, err := r.pool.Query(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("list agents: %w", err)
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[domain.AgentRow])
}
