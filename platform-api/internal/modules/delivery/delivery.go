// Package delivery serves mark8ly's delivery health to the console: the
// background jobs (outbox) that are stuck or failed, and the emails that
// failed or bounced, with retry and give-up for jobs (issue #142).
//
// It proxies mark8ly's `/admin/outbox` and `/admin/email-sends` through the
// federation contract and holds no state of its own; mark8ly audits the
// writes. It imports no other module.
package delivery

import (
	"log/slog"
	"net/http"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/delivery/internal/handler"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/delivery/internal/service"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/federation"
)

// Config is what the module needs from the composition root.
type Config struct {
	// Fed calls the products. Never nil.
	Fed *federation.Client
	// OutboxSlugs and EmailSendsSlugs are the products declaring each endpoint,
	// separately because a product can serve one without the other. Empty is
	// legitimate and answers 501, never an empty 200.
	OutboxSlugs     []string
	EmailSendsSlugs []string
	// Verifier authenticates. Never nil: httpx.RegisterModule refuses without one.
	Verifier *auth.Verifier
	// Log is required: the failure path writes to it, and a nil logger would
	// panic only during an outage.
	Log *slog.Logger
}

// Register mounts the module's routes.
func Register(mux *http.ServeMux, cfg Config) {
	if cfg.Log == nil {
		panic("delivery: refusing to register with a nil Log — the federation failure path writes to it")
	}
	handler.New(service.New(cfg.Fed, cfg.OutboxSlugs, cfg.EmailSendsSlugs, cfg.Log), cfg.Log).Routes(mux, cfg.Verifier)
}
