// Package catalog serves the plan and promo catalogs products read.
//
// # Why a module of its own
//
// The billing module is a federation proxy: it asks the products for their
// billing data and holds no table of its own. These two reads are the opposite
// — they read the console's own `plan_catalog_*` and `promo_codes` tables
// directly, for the products to consume. Different data source, different
// consumers (machines, not the console), different contract (the
// byte-for-byte published JSON mark8ly pins, not this API's envelope). Folding
// them into billing would give that module a database dependency it
// deliberately does not have.
//
// # Its routes
//
//	GET /v1/plan-catalog?mode=test|live    capability read-plan-catalog
//	GET /v1/promo-catalog?mode=test|live   capability read-promo-catalog
//
// Both answer the same JSON the console's /api/v1/plan-catalog and
// /api/v1/promo-catalog routes do, ETag and 304 included, so a consumer can be
// pointed at either. The success AND error bodies are the console's own, not
// the platform envelope; only a refusal by the auth layer (401/403) is
// enveloped, and consumers read those by status alone.
package catalog

import (
	"log/slog"
	"net/http"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/catalog/internal/handler"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/catalog/internal/service"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
)

// Config is what the module needs from the composition root.
type Config struct {
	Pool     *pgxpool.Pool
	Verifier *auth.Verifier
	Log      *slog.Logger
}

// Register mounts the module's routes. Called through httpx.RegisterModule.
func Register(mux *http.ServeMux, cfg Config) {
	handler.New(service.New(cfg.Pool), cfg.Log).Routes(mux, cfg.Verifier)
}
