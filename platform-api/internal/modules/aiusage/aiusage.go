// Package aiusage is the console's AI cost and token usage ledger.
//
// The collector copies agentgateway's request log (metadata only, never prompts)
// into ai_usage_events and ai_usage_hourly and keeps 35 days; the routes read it.
// Costs are the gateway's estimate or a rate-card price, not an invoice.
// Every route gates on `platform` and there are no write verbs.
package aiusage

import (
	"log/slog"
	"net/http"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/aiusage/internal/handler"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/aiusage/internal/service"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
)

// Config is what the module needs from the composition root.
type Config struct {
	Pool     *pgxpool.Pool
	Verifier *auth.Verifier
	Log      *slog.Logger
}

// Register mounts the module's routes. Called through httpx.RegisterModule,
// which is what enforces the verifier.
func Register(mux *http.ServeMux, cfg Config) {
	handler.New(service.New(cfg.Pool), cfg.Log).Routes(mux, cfg.Verifier)
}
