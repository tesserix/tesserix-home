// Package onboardingrequests federates the assisted-onboarding queue of products that declare
// the `onboarding-requests` endpoint: list, detail, per-file download links and status changes.
package onboardingrequests

import (
	"log/slog"
	"net/http"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/onboardingrequests/internal/handler"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/onboardingrequests/internal/service"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/federation"
)

// Config is what the module needs from the composition root.
type Config struct {
	Fed *federation.Client
	// Development has its own registry, never included in any production fan-out.
	Development *federation.Client
	// Slugs are the products declaring `onboarding-requests`; none answers 501.
	Slugs    []string
	Verifier *auth.Verifier
	Log      *slog.Logger
}

// Register mounts the routes.
func Register(mux *http.ServeMux, cfg Config) {
	if cfg.Log == nil {
		panic("onboardingrequests: refusing to register with a nil Log")
	}
	handler.New(service.New(cfg.Fed, cfg.Slugs), cfg.Log).Routes(mux, cfg.Verifier, false)
	if cfg.Development != nil {
		handler.New(service.New(cfg.Development, []string{"mark8ly"}), cfg.Log).Routes(mux, cfg.Verifier, true)
	}
}
