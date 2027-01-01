package aiusage

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/aiusage/internal/capcheck"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/aiusage/internal/collect"
)

// CollectResult is what one collection pass did.
type CollectResult = collect.Result

// Collect copies new gateway requests into the ledger and applies its 35-day retention.
func Collect(ctx context.Context, gateway, ledger *pgxpool.Pool, now time.Time) (CollectResult, error) {
	return collect.Run(ctx, gateway, ledger, now)
}

// SyncAgents snapshots the agent registry's agents into the ledger.
func SyncAgents(ctx context.Context, registry, ledger *pgxpool.Pool) (int, error) {
	return collect.Agents(ctx, registry, ledger)
}

// CapPut overwrites the gateway's denylist parameter.
type CapPut = capcheck.Put

// EnforceCaps cuts every capped app at or over its cap this UTC month, audits each cut, then writes the denylist.
func EnforceCaps(ctx context.Context, ledger *pgxpool.Pool, put CapPut, now time.Time) ([]string, error) {
	return capcheck.EnforceCaps(ctx, ledger, put, now)
}
