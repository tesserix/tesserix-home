// Package tenantusage serves each tenant's usage for one month to the console,
// which splits a product's AWS bill across its stores by it (the per-store cost
// estimates on mark8ly's Billing page, issue #721).
//
// It proxies mark8ly's `/admin/usage` through the federation contract and
// holds no state of its own. It imports no other module.
package tenantusage

import (
	"log/slog"
	"net/http"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/tenantusage/internal/handler"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/tenantusage/internal/service"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/federation"
)

// Config is what the module needs from the composition root.
type Config struct {
	// Fed calls the products. Never nil.
	Fed *federation.Client
	// Slugs are the products declaring the `usage` endpoint. Empty is
	// legitimate and answers 501, never an empty 200.
	Slugs []string
	// Verifier authenticates. Never nil: httpx.RegisterModule refuses without one.
	Verifier *auth.Verifier
	// Log is required: the failure path writes to it.
	Log *slog.Logger
}

// Register mounts the module's routes.
func Register(mux *http.ServeMux, cfg Config) {
	if cfg.Log == nil {
		panic("tenantusage: refusing to register with a nil Log — the federation failure path writes to it")
	}
	handler.New(service.New(cfg.Fed, cfg.Slugs, cfg.Log), cfg.Log).Routes(mux, cfg.Verifier)
}
