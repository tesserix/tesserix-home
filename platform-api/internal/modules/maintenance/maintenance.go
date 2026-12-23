// Package maintenance is a product's maintenance switch (mark8ly#1576).
//
// An operator turns it on in the console; the product polls GET /v1/maintenance
// and closes the surfaces it names. Kept apart from announcements on purpose:
// an announcement informs, while maintenance changes what the product does
// (blocks checkout and writes). The API contract is docs/MAINTENANCE-API.md.
package maintenance

import (
	"log/slog"
	"net/http"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/maintenance/internal/handler"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/maintenance/internal/service"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/productscope"
)

// Config is what the module needs from the composition root.
type Config struct {
	Pool     *pgxpool.Pool
	Verifier *auth.Verifier
	Log      *slog.Logger
	// Scope maps a product's role to its product, and lists the products an
	// operator may switch. Nil refuses everyone.
	Scope *productscope.Registry
	// DevelopmentSubjects are machine subjects that read their product's
	// development state.
	DevelopmentSubjects []string
}

// Register mounts the module's routes.
func Register(mux *http.ServeMux, cfg Config) {
	handler.New(service.New(cfg.Pool), cfg.Log, cfg.Scope, cfg.DevelopmentSubjects).Routes(mux, cfg.Verifier)
}
