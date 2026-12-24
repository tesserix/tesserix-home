// Command server is the platform API.
//
// It composes the kernel and the domain modules and serves them as one
// process — the modular monolith ADR-003 D2 chose. Today it composes no
// modules: this is the scaffold from #277, and its job is to prove the delivery
// path end to end while the only thing at risk is a health check.
//
// This file is also the one place allowed to import every module. Composition
// happens here, which is why the boundary rule in internal/architecture applies
// to modules/ and not to cmd/.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/aiusage"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/announcements"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/audit"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/billing"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/catalog"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/conversions"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/crm"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/delivery"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/emailtemplates"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/entities"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/kpis"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/maintenance"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/onboardingfunnel"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/onboardingrequests"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/site"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/sources"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/tenants"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/tenantusage"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/tickets"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/config"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/database"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/federation"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/httpx"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/reqid"
)

func main() {
	// Wrapped in reqid.LogHandler so every line logged with a request's context
	// carries its id.
	//
	// Not decoration. Two log lines in this service exist precisely because the
	// client is told deliberately less than the log knows — auth's "token
	// rejected", which answers one 401 for four different failures, and the
	// modules' "request failed", which hides a driver error behind a generic
	// 500. The request id is the only thing joining what the caller saw to what
	// actually happened, and without this wrapper it reached neither line.
	log := slog.New(reqid.LogHandler(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{
		Level: slog.LevelInfo,
	})))
	slog.SetDefault(log)

	if err := run(log); err != nil {
		log.Error("startup failed", slog.Any("error", err))
		os.Exit(1)
	}
}

func run(log *slog.Logger) error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	pool, err := database.Open(ctx, cfg.Database)
	if err != nil {
		return err
	}
	defer pool.Close()

	log.Info("connected",
		slog.String("database", cfg.Database.String()),
		slog.String("env", cfg.Env),
	)

	// Discovery happens here, at startup, so an unreachable Zitadel refuses to
	// boot rather than failing every request. A service that starts unable to
	// verify tokens can only fail closed, which is a harder outage to read.
	verifier, err := auth.NewVerifierFromConfig(ctx, auth.Config{
		Enabled:         cfg.Auth.Enabled,
		Issuer:          cfg.Auth.Issuer,
		ProjectID:       cfg.Auth.ProjectID,
		ConsoleClientID: cfg.Auth.ConsoleClientID,
		CognitoIssuer:   cfg.Auth.CognitoIssuer,
		CognitoClientID: cfg.Auth.CognitoClientID,
		Log:             log,
	})
	if err != nil {
		return err
	}

	if cfg.Auth.IAM != nil {
		if verifier == nil {
			return errors.New("IAM_PRINCIPALS requires authentication to be enabled")
		}
		if err := verifier.SetIAM(cfg.Auth.IAM); err != nil {
			return err
		}
		log.Info("IAM caller identity enabled")
	}

	if verifier == nil {
		// Loud on purpose. This is legitimate only while the service composes
		// no modules; the router refuses to register one without a verifier, so
		// the state cannot outlive its justification silently.
		log.Warn("authentication is DISABLED — legitimate only while no module is served",
			slog.String("enable_with", "PLATFORM_API_AUTH_ENABLED=true"),
		)
	} else {
		log.Info("authentication enabled",
			slog.String("issuer", cfg.Auth.Issuer),
			slog.String("audience", cfg.Auth.ProjectID),
		)
	}

	mux := httpx.Router(pool, verifier, log)

	// Modules register here, on the bare mux. This is the one file allowed to
	// import every module — internal/modules/doc.go explains why the boundary
	// rule applies to modules/ and not to cmd/.
	//
	// Through RegisterModule rather than by calling a module's Register
	// directly: that is what refuses to serve a domain module without a
	// verifier, and the refusal is worth more than the one line it costs. Each
	// module's own tests register the same way, so no path to being served
	// skips the guard.
	httpx.RegisterModule(mux, verifier, "aiusage", func(m *http.ServeMux) {
		aiusage.Register(m, aiusage.Config{Pool: pool.Pool, Verifier: verifier, Log: log})
	})
	httpx.RegisterModule(mux, verifier, "tickets", func(m *http.ServeMux) {
		tickets.Register(m, tickets.Config{Pool: pool.Pool, Verifier: verifier, Log: log, Scope: cfg.ProductScope})
	})
	httpx.RegisterModule(mux, verifier, "supportchat", func(m *http.ServeMux) {
		supportchat.Register(m, supportchat.Config{Pool: pool.Pool, Verifier: verifier, Log: log, Scope: cfg.ProductScope, DevelopmentSubjects: cfg.DevelopmentSubjects, AttachmentsBucket: cfg.ChatAttachmentsBucket})
	})
	httpx.RegisterModule(mux, verifier, "crm", func(m *http.ServeMux) {
		crm.Register(m, crm.Config{Pool: pool.Pool, Verifier: verifier, Log: log})
	})
	httpx.RegisterModule(mux, verifier, "catalog", func(m *http.ServeMux) {
		catalog.Register(m, catalog.Config{Pool: pool.Pool, Verifier: verifier, Log: log})
	})
	httpx.RegisterModule(mux, verifier, "site", func(m *http.ServeMux) {
		site.Register(m, site.Config{Pool: pool.Pool, Verifier: verifier, Log: log, SiteOrigin: cfg.SiteOrigin, ErasureHashKey: cfg.ErasureHashKey})
	})
	// Federation client, shared by every module that reads another product.
	// Built here rather than per-module: the registry is one deployment-wide
	// fact, and two clients would mean two connection pools to the same hosts.
	fed, err := federationClient(ctx, cfg.Federation)
	if err != nil {
		return err
	}

	httpx.RegisterModule(mux, verifier, "audit", func(m *http.ServeMux) {
		audit.Register(m, audit.Config{
			Fed:      fed,
			Slugs:    cfg.Federation.Slugs(),
			Verifier: verifier,
			Log:      log,
		})
	})

	httpx.RegisterModule(mux, verifier, "billing", func(m *http.ServeMux) {
		billing.Register(m, billing.Config{
			Fed: fed,
			// SlugsImplementing, not Slugs: §8.2 says a product with no
			// billing concept implements none of these endpoints, so asking
			// one that does not answers 404 and shows as a failed source on a
			// revenue page — where red reads as lost money.
			Slugs:    cfg.Federation.SlugsImplementing("billing"),
			Verifier: verifier,
			Log:      log,
		})
	})

	httpx.RegisterModule(mux, verifier, "entities", func(m *http.ServeMux) {
		// Built here rather than inside the module so the module never sees
		// the registry: every other module takes plain slugs, and this one
		// needs one fact more — which types each product declared.
		types := make(map[string][]string)
		for _, slug := range cfg.Federation.Slugs() {
			if product, ok := cfg.Federation.Get(slug); ok {
				types[slug] = product.Entities()
			}
		}
		entities.Register(m, entities.Config{
			Fed: fed, Types: types, Verifier: verifier, Log: log,
		})
	})

	httpx.RegisterModule(mux, verifier, "sources", func(m *http.ServeMux) {
		// Built here rather than inside the module for the same reason the
		// entities block above is: the module never sees the registry. That
		// matters more here than there — federation.Product carries service
		// coordinates, and this is the one module whose entire job is to marshal
		// what it is handed into a response.
		endpoints := make(map[string][]string)
		entities := make(map[string][]string)
		for _, slug := range cfg.Federation.Slugs() {
			if product, ok := cfg.Federation.Get(slug); ok {
				endpoints[slug] = product.Endpoints()
				entities[slug] = product.Entities()
			}
		}
		sources.Register(m, sources.Config{
			Endpoints: endpoints, Entities: entities, Verifier: verifier, Log: log,
		})
	})

	httpx.RegisterModule(mux, verifier, "kpis", func(m *http.ServeMux) {
		kpis.Register(m, kpis.Config{
			Fed: fed,
			// Slugs, not SlugsImplementing: §3.1 is universal. A product with
			// no metrics answers 501 rather than not mounting the route, and
			// carrying that 501 to the console is the module's whole purpose.
			Slugs:    cfg.Federation.Slugs(),
			Verifier: verifier,
			Log:      log,
		})
	})

	httpx.RegisterModule(mux, verifier, "conversions", func(m *http.ServeMux) {
		conversions.Register(m, conversions.Config{
			Fed: fed,
			// SlugsImplementing, for the same reason the onboardingfunnel
			// block gives: /admin/conversions is mark8ly's own route, not a
			// §3 contract endpoint. A product that has not declared it is
			// refused before it is called, rather than 404ing and reading as
			// an outage.
			Slugs:    cfg.Federation.SlugsImplementing("conversions"),
			Verifier: verifier,
			Log:      log,
		})
	})

	httpx.RegisterModule(mux, verifier, "onboardingfunnel", func(m *http.ServeMux) {
		onboardingfunnel.Register(m, onboardingfunnel.Config{
			Fed: fed,
			// SlugsImplementing, not Slugs: /admin/onboarding/funnel is the
			// product's own route, not a §3 contract endpoint, and a product
			// without one does not answer 501 — it does not mount the route
			// at all. Asking it would 404 and surface to an operator as a
			// failed source when the honest answer is that the product has no
			// funnel. Same distinction the outbox and tenants blocks draw.
			Slugs:    cfg.Federation.SlugsImplementing("onboarding"),
			Verifier: verifier,
			Log:      log,
		})
	})

	httpx.RegisterModule(mux, verifier, "emailtemplates", func(m *http.ServeMux) {
		emailtemplates.Register(m, emailtemplates.Config{
			Fed: fed,
			// SlugsImplementing, not Slugs: a transactional email registry is
			// not universal. A product that keeps none does not answer 501 —
			// it does not mount the route at all — so asking it would 404 and
			// read to an operator as a failed source. Same distinction the
			// outbox and onboarding blocks draw.
			//
			// NOTHING DECLARES THIS YET. FEDERATION_MARK8LY_ENDPOINTS is
			// `outbox,onboarding,billing,inbox,conversions` in the cluster, so
			// this surface answers 501 until `email-templates` is added to it —
			// which is deliberate, and the honest order: the declaration is
			// what says mark8ly's half of the contract is deployed, and it is
			// a configuration change made after that deploy rather than an
			// assumption baked in here.
			Slugs:    cfg.Federation.SlugsImplementing("email-templates"),
			Verifier: verifier,
			Log:      log,
		})
	})

	httpx.RegisterModule(mux, verifier, "delivery", func(m *http.ServeMux) {
		delivery.Register(m, delivery.Config{
			Fed: fed,
			// SlugsImplementing for both, and separately: a product declares
			// `outbox` and `email-sends` independently, and one that serves
			// neither is not asked.
			OutboxSlugs:     cfg.Federation.SlugsImplementing("outbox"),
			EmailSendsSlugs: cfg.Federation.SlugsImplementing("email-sends"),
			Verifier:        verifier,
			Log:             log,
		})
	})

	// Never register development in the shared product registry. Only the
	// dedicated assistance routes can use this independently signed client.
	var devAssistance *federation.Client
	if base := os.Getenv("MARK8LY_DEVELOPMENT_ASSISTANCE_URL"); base != "" {
		devReg := federation.NewRegistry([]federation.Product{{Slug: "mark8ly", Services: []federation.Service{
			{Name: "marketplace-api", BaseURL: base, Endpoints: []string{"onboarding-requests"}},
		}}})
		devAssistance, err = federationClient(ctx, devReg)
		if err != nil {
			return err
		}
	}

	httpx.RegisterModule(mux, verifier, "onboardingrequests", func(m *http.ServeMux) {
		onboardingrequests.Register(m, onboardingrequests.Config{
			Development: devAssistance,
			Fed:         fed,
			// SlugsImplementing: only a product declaring `onboarding-requests` is asked; none answers 501.
			Slugs:    cfg.Federation.SlugsImplementing("onboarding-requests"),
			Verifier: verifier,
			Log:      log,
		})
	})

	httpx.RegisterModule(mux, verifier, "tenantusage", func(m *http.ServeMux) {
		tenantusage.Register(m, tenantusage.Config{
			Fed: fed,
			// SlugsImplementing: only a product declaring `usage` is asked; none
			// answers 501, so "not wired" never reads as "no usage".
			Slugs:    cfg.Federation.SlugsImplementing("usage"),
			Verifier: verifier,
			Log:      log,
		})
	})

	httpx.RegisterModule(mux, verifier, "announcements", func(m *http.ServeMux) {
		announcements.Register(m, announcements.Config{
			Pool: pool.Pool, Verifier: verifier, Log: log, Scope: cfg.ProductScope,
			// The audience preview. Satisfied HERE rather than by importing
			// the tenants module, which internal/modules/doc.go forbids —
			// see the type's own comment.
			Tenants: tenantCounter{
				fed: fed, reg: cfg.Federation,
				// The page each product is asked for. A product returning
				// exactly this many is reported as "more than N" rather than
				// as a total, because the federated contract carries no count.
				limit: 500,
			},
		})
	})
	httpx.RegisterModule(mux, verifier, "maintenance", func(m *http.ServeMux) {
		maintenance.Register(m, maintenance.Config{Pool: pool.Pool, Verifier: verifier, Log: log, Scope: cfg.ProductScope, DevelopmentSubjects: cfg.DevelopmentSubjects})
	})
	httpx.RegisterModule(mux, verifier, "tenants", func(m *http.ServeMux) {
		tenants.Register(m, tenants.Config{
			Fed: fed,
			// SlugsServing, not Slugs: §3.4's entity type is product-defined,
			// so a product federating audit logs does not necessarily have
			// tenants. Asking one that does not would answer 404 and surface
			// to an operator as a failed source, when the honest answer is
			// that the product has none.
			Slugs:    cfg.Federation.SlugsServing("tenants"),
			Verifier: verifier,
			Log:      log,
		})
	})

	server := &http.Server{
		Addr: ":" + cfg.Port,
		// Wrapped after registration, not before: WithMiddleware takes a
		// finished handler, and a mux that had already been wrapped could not
		// have had modules added to it.
		Handler: httpx.WithMiddleware(mux),
		// A request that has not sent its headers in this long is not a
		// request. Without these an idle connection holds a goroutine
		// indefinitely, which is a slow way to run out of them.
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	errs := make(chan error, 1)
	go func() {
		log.Info("listening", slog.String("addr", server.Addr))
		if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errs <- err
		}
	}()

	select {
	case err := <-errs:
		return err
	case <-ctx.Done():
		log.Info("shutting down")
	}

	// Drain in flight requests before the process goes.
	//
	// Knative sends SIGTERM and then waits; without this, requests being served
	// at that moment are severed. The timeout bounds the wait so a stuck
	// request cannot block the rollout indefinitely.
	shutdownCtx, cancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
	defer cancel()

	if err := server.Shutdown(shutdownCtx); err != nil {
		return err
	}
	log.Info("stopped")
	return nil
}

// federationClient builds the shared federation client. When any product is
// configured it builds the SigV4-signing client the services are called
// through — with this process's own AWS role.
func federationClient(ctx context.Context, reg *federation.Registry) (*federation.Client, error) {
	if len(reg.Slugs()) == 0 {
		return federation.NewClient(reg, nil), nil
	}
	awsCfg, err := awsconfig.LoadDefaultConfig(ctx)
	if err != nil {
		return nil, fmt.Errorf("federation: loading AWS config: %w", err)
	}
	if awsCfg.Region == "" {
		return nil, errors.New("federation: a product is configured but no AWS region is set")
	}
	signed := &http.Client{
		Timeout:   8 * time.Second,
		Transport: federation.NewSigV4Transport(http.DefaultTransport, awsCfg.Credentials, awsCfg.Region),
	}
	return federation.NewClient(reg, signed), nil
}
