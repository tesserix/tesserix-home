// Package site serves the marketing site's form intake.
//
// # What it is
//
// The site's contact form and product waitlist, moved from apps/web's Next.js
// routes (which wrote straight to the database) behind platform-api, so the
// site's intake Lambda holds an IAM identity and one capability, `site-intake`,
// instead of database credentials. The capability is machine-only and separate
// from `crm`: a form handler can file a lead and cannot read the CRM.
//
// # Its routes
//
//	POST /v1/site/contact                    a contact-form message → the CRM
//	POST /v1/site/waitlist                   "notify me when this launches"
//	GET  /v1/site/waitlist/unsubscribe       the one-click opt-out (HTML)
//
// All three require `site-intake`. The unsubscribe route answers an HTML page,
// not the envelope, because a person opens it from an email.
//
// # What it does not do
//
// Validating that a waitlist product slug is a real product needs the CMS,
// which this service has no access to. The caller (apps/web) keeps that check;
// this module only refuses a slug that is not shaped like one.
package site

import (
	"log/slog"
	"net/http"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/site/internal/handler"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/site/internal/service"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
)

// Config is what the module needs from the composition root.
type Config struct {
	Pool     *pgxpool.Pool
	Verifier *auth.Verifier
	Log      *slog.Logger
	// SiteOrigin is where the unsubscribe page's "back" link points. Empty means
	// https://tesserix.app, apps/web's own default.
	SiteOrigin string
	// ErasureHashKey is CRM_ERASURE_HASH_KEY, the console's erasure-hash secret.
	// Optional; without it intake fails closed once any erasure is recorded.
	ErasureHashKey string
}

// Register mounts the module's routes. Called through httpx.RegisterModule.
func Register(mux *http.ServeMux, cfg Config) {
	handler.New(service.New(cfg.Pool, cfg.ErasureHashKey), cfg.Log, cfg.SiteOrigin).Routes(mux, cfg.Verifier)
}
