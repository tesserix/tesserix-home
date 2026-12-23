// Package handler is the maintenance module's HTTP surface.
package handler

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"slices"
	"time"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/maintenance/internal/service"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/httpx"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/idempotency"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/productscope"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/write"
)

const maxBodyBytes = 1 << 14

var (
	errNoPrincipal     = errors.New("no principal on the request")
	errUnscopedMachine = errors.New("this caller is not configured for any product")
)

// Store is what the handler needs from the service. An interface so the tests
// can drive the error paths without a database.
type Store interface {
	Current(ctx context.Context, product, env string) (service.State, error)
	History(ctx context.Context, product, env string) ([]service.Change, error)
	Set(ctx context.Context, actor, product, env string, in service.Input, key *idempotency.Key) (write.Result, error)
}

type Handler struct {
	store Store
	log   *slog.Logger
	scope *productscope.Registry
	// devSubjects are machine subjects that read their product's development
	// state; every other machine reads production.
	devSubjects []string
}

func New(store Store, log *slog.Logger, scope *productscope.Registry, devSubjects []string) *Handler {
	return &Handler{store: store, log: log, scope: scope, devSubjects: devSubjects}
}

// Routes registers the module's paths.
//
// The product read follows GET /v1/announcements exactly: a machine
// capability, the product from the caller's scope, and no parameters at all.
// The environment comes from the caller too, never the request. The operator
// routes name the product in the path and the environment in `?environment=`
// (production when absent), and gate on `platform` to look, plus
// `manage-maintenance` to change it.
func (h *Handler) Routes(mux *http.ServeMux, verifier *auth.Verifier) {
	mux.Handle("GET /v1/maintenance", auth.Authenticate(verifier, h.log,
		auth.RequireCapability(auth.CapReadMaintenance, h.log, http.HandlerFunc(h.read))))

	mux.Handle("GET /v1/maintenance/{product}", auth.Authenticate(verifier, h.log,
		auth.RequireCapability(auth.CapPlatform, h.log, http.HandlerFunc(h.operatorRead))))
	mux.Handle("PUT /v1/maintenance/{product}", auth.Authenticate(verifier, h.log,
		auth.RequireCapability(auth.CapPlatform, h.log,
			auth.RequireCapability(auth.CapManageMaintenance, h.log, http.HandlerFunc(h.set)))))
}

// read answers a product's poll.
//
// FAIL-OPEN CONTRACT: products treat any non-200 as "not in maintenance". So
// every failure here is an error envelope, never a body carrying `active`.
func (h *Handler) read(w http.ResponseWriter, r *http.Request) {
	// No parameters. A `?product=` would let a caller ask about a product it
	// does not speak for.
	if err := httpx.RejectUnknownParameters(r.URL.Query(), nil); err != nil {
		h.fail(w, r, err)
		return
	}
	principal, ok := auth.FromContext(r.Context())
	if !ok {
		h.fail(w, r, errNoPrincipal)
		return
	}
	product, scoped := h.scope.ProductFor(principal.Subject)
	if !scoped {
		h.log.ErrorContext(r.Context(),
			"a maintenance caller resolves to no product — PRODUCT_SCOPE_* or IAM_PRINCIPALS is missing an entry for this subject",
			slog.String("subject", principal.Subject))
		h.fail(w, r, errUnscopedMachine)
		return
	}
	env := service.Production
	if slices.Contains(h.devSubjects, principal.Subject) {
		env = service.Development
	}
	state, err := h.store.Current(r.Context(), product, env)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	// Products poll every 30-60s; this lets an intermediary or the caller's
	// own cache absorb repeats. Set only on success, so an error is not kept.
	w.Header().Set("Cache-Control", "max-age=30")
	httpx.WriteData(w, r, http.StatusOK, map[string]any{"maintenance": state}, h.log)
}

func (h *Handler) operatorRead(w http.ResponseWriter, r *http.Request) {
	product, env, ok := h.target(w, r)
	if !ok {
		return
	}
	state, err := h.store.Current(r.Context(), product, env)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	history, err := h.store.History(r.Context(), product, env)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteData(w, r, http.StatusOK, map[string]any{"maintenance": state, "history": history}, h.log)
}

type setRequest struct {
	Active   bool       `json:"active"`
	Surfaces []string   `json:"surfaces"`
	Message  *string    `json:"message"`
	EndsAt   *time.Time `json:"ends_at"`
}

func (h *Handler) set(w http.ResponseWriter, r *http.Request) {
	principal, ok := auth.FromContext(r.Context())
	if !ok {
		h.fail(w, r, errNoPrincipal)
		return
	}
	product, env, ok := h.target(w, r)
	if !ok {
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBodyBytes))
	if err != nil {
		h.fail(w, r, httpx.BadRequest("the request body could not be read"))
		return
	}
	var req setRequest
	if err := json.Unmarshal(body, &req); err != nil {
		h.fail(w, r, httpx.BadRequest("the request body is not valid JSON"))
		return
	}
	var key *idempotency.Key
	if k, asked, err := idempotency.FromRequest(r, principal.Subject, "maintenance.set", body); err != nil {
		h.fail(w, r, err)
		return
	} else if asked {
		key = &k
	}
	written, err := h.store.Set(r.Context(), principal.Subject, product, env, service.Input{
		Active: req.Active, Surfaces: req.Surfaces, Message: req.Message, EndsAt: req.EndsAt,
	}, key)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpx.WriteData(w, r, written.Status, written.Body, h.log)
}

// target reads an operator route's product and environment. A product this
// deployment does not declare is refused, so a typo cannot create maintenance
// state for a product nobody reads.
func (h *Handler) target(w http.ResponseWriter, r *http.Request) (string, string, bool) {
	query := r.URL.Query()
	if err := httpx.RejectUnknownParameters(query, []string{"environment"}); err != nil {
		h.fail(w, r, err)
		return "", "", false
	}
	env := query.Get("environment")
	if env == "" {
		env = service.Production
	}
	if !service.IsEnvironment(env) {
		h.fail(w, r, httpx.BadRequest("environment must be production or development"))
		return "", "", false
	}
	product := r.PathValue("product")
	if !h.scope.HasProduct(product) {
		h.fail(w, r, httpx.NotFound("no such product"))
		return "", "", false
	}
	return product, env, true
}

func (h *Handler) fail(w http.ResponseWriter, r *http.Request, err error) {
	var envelope httpx.Error
	switch {
	case errors.As(err, &envelope):
	case errors.Is(err, errUnscopedMachine), errors.Is(err, errNoPrincipal):
		envelope = httpx.Forbidden("this caller is not configured for any product")
	case errors.Is(err, service.ErrRefused):
		envelope = httpx.Validation(err.Error(), nil)
	default:
		h.log.ErrorContext(r.Context(), "maintenance request failed", slog.Any("error", err))
		envelope = httpx.Internal("request failed")
	}
	httpx.WriteError(w, r, envelope, h.log)
}
