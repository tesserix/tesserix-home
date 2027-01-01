// Package capcheck cuts an app's AI when its month's usage reaches its cap.
package capcheck

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/tesserix/tesserix-home/platform-api/internal/platform/audit"
)

// Actor is who the automatic cut is recorded as; the console shows it as the monthly cap.
const Actor = "system:ai-cap"

// Put overwrites the gateway's denylist parameter with value.
type Put func(ctx context.Context, value string) error

// EnforceCaps cuts every capped app at or over its cap this UTC month, audits each cut,
// then writes the denylist, all in one transaction: if the list can't be written, nothing is cut.
// An app restored with allow over cap this month is left alone until the month ends.
func EnforceCaps(ctx context.Context, db *pgxpool.Pool, put Put, now time.Time) (cut []string, err error) {
	now = now.UTC()
	monthStart := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC)
	month := monthStart.Format("2006-01")

	err = pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		// The console's Cut AI and Restore take the same lock: one denylist writer at a time.
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext('billing_switches_denylist'))`); err != nil {
			return fmt.Errorf("capcheck: waiting for the denylist lock: %w", err)
		}
		rows, err := tx.Query(ctx, `
			SELECT a.id, a.ai_cap_usd::float8
			  FROM billing_apps a
			  JOIN ai_usage_events e ON e.service_name = a.gateway_actor AND e.occurred_at >= $1
			 WHERE a.ai_cap_usd IS NOT NULL AND a.gateway_actor IS NOT NULL
			   AND NOT EXISTS (SELECT 1 FROM billing_switches s
			                    WHERE s.app_id = a.id AND s.switch = 'cut-ai'
			                      AND (s.restored_at IS NULL OR s.over_cap_month = $2))
			 GROUP BY a.id, a.ai_cap_usd
			HAVING sum(e.cost_usd) >= a.ai_cap_usd
			 ORDER BY a.id`, monthStart, month)
		if err != nil {
			return fmt.Errorf("capcheck: reading usage against caps: %w", err)
		}
		type over struct {
			id     string
			capUSD float64
		}
		var apps []over
		for rows.Next() {
			var o over
			if err := rows.Scan(&o.id, &o.capUSD); err != nil {
				return err
			}
			apps = append(apps, o)
		}
		if err := rows.Err(); err != nil {
			return err
		}

		for _, a := range apps {
			if _, err := tx.Exec(ctx,
				`INSERT INTO billing_switches (app_id, switch, actor, reason) VALUES ($1, 'cut-ai', $2, $3)`,
				a.id, Actor, fmt.Sprintf("monthly AI cap of $%.2f reached", a.capUSD)); err != nil {
				return fmt.Errorf("capcheck: cutting %s: %w", a.id, err)
			}
			if err := audit.Write(ctx, tx, audit.Entry{
				Actor: Actor, Action: "billing.switch.apply", Target: "billing/" + a.id,
				Summary: map[string]int{"cut_ai": 1}, OccurredAt: now,
			}); err != nil {
				return err
			}
			cut = append(cut, a.id)
		}

		// The same list the console's writeDenylist derives.
		var actors []string
		if err := tx.QueryRow(ctx, `
			SELECT coalesce(array_agg(DISTINCT a.gateway_actor ORDER BY a.gateway_actor), '{}')
			  FROM billing_switches s JOIN billing_apps a ON a.id = s.app_id
			 WHERE s.switch = 'cut-ai' AND s.restored_at IS NULL AND a.gateway_actor IS NOT NULL`).Scan(&actors); err != nil {
			return fmt.Errorf("capcheck: reading the denylist: %w", err)
		}
		list, _ := json.Marshal(actors)
		if err := put(ctx, string(list)); err != nil {
			return fmt.Errorf("capcheck: writing the denylist: %w", err)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return cut, nil
}
