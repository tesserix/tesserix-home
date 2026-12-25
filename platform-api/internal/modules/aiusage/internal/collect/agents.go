package collect

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Agents replaces the agent snapshot with the newest live version of every registered agent.
func Agents(ctx context.Context, registry, ledger *pgxpool.Pool) (int, error) {
	rows, err := registry.Query(ctx, `
		SELECT DISTINCT ON (namespace, name)
			namespace, name, uid::text, tag,
			COALESCE(spec->>'title', ''),
			COALESCE(spec->'model'->>'name', ''),
			COALESCE((SELECT value FROM jsonb_each_text(CASE WHEN jsonb_typeof(annotations) = 'object' THEN annotations ELSE '{}' END) WHERE key LIKE '%/release-state' LIMIT 1), ''),
			updated_at
		FROM registry.artifacts
		WHERE kind = 'Agent' AND deletion_timestamp IS NULL
		ORDER BY namespace, name, updated_at DESC`)
	if err != nil {
		return 0, fmt.Errorf("read the agent registry: %w", err)
	}
	agents, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) ([]any, error) { return row.Values() })
	if err != nil {
		return 0, fmt.Errorf("read the agent registry: %w", err)
	}

	err = pgx.BeginFunc(ctx, ledger, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `DELETE FROM ai_agents`); err != nil {
			return err
		}
		_, err := tx.CopyFrom(ctx, pgx.Identifier{"ai_agents"},
			[]string{"product", "name", "id", "version", "title", "model", "release_state", "updated_at"},
			pgx.CopyFromRows(agents))
		return err
	})
	if err != nil {
		return 0, fmt.Errorf("store the agent snapshot: %w", err)
	}
	return len(agents), nil
}
