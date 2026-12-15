// Package handler is the tenantusage module's HTTP surface.
//
//	GET /v1/tenant-usage?source=<slug>&month=YYYY-MM   each tenant's usage that month
//
// `billing`: the rows carry each store's GMV and sit beside revenue on the
// Billing page. Nothing here logs a row.
package handler

import (
	"errors"
	"log/slog"
	"net/http"
	"regexp"
	"strings"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/tenantusage/internal/service"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/federation"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/httpx"
)

// Handler serves the module.
type Handler struct {
	svc *service.Service
	log *slog.Logger
}

func New(svc *service.Service, log *slog.Logger) *Handler {
	return &Handler{svc: svc, log: log}
}

// Route is one of the module's paths.
type Route struct {
	Method  string
	Pattern string
	handler func(*Handler) http.HandlerFunc
}

// RouteTable is every route, and the only place they are declared;
// capability_test ranges over it.
var RouteTable = []Route{
	{Method: http.MethodGet, Pattern: "/v1/tenant-usage",
		handler: func(h *Handler) http.HandlerFunc { return h.usage }},
}

var monthPattern = regexp.MustCompile(`^\d{4}-\d{2}$`)

// Routes mounts the table behind its gates.
func (h *Handler) Routes(mux *http.ServeMux, verifier *auth.Verifier) {
	for _, r := range RouteTable {
		mux.Handle(r.Method+" "+r.Pattern, auth.Authenticate(verifier, h.log,
			auth.RequireCapability(auth.CapBilling, h.log, r.handler(h))))
	}
}

func (h *Handler) usage(w http.ResponseWriter, r *http.Request) {
	principal, ok := auth.FromContext(r.Context())
	if !ok {
		httpx.WriteError(w, r, httpx.Unauthorized("no principal on an authenticated route"), h.log)
		return
	}
	query := r.URL.Query()
	if err := httpx.RejectUnknownParameters(query, []string{"source", "month"}); err != nil {
		httpx.WriteError(w, r, err, h.log)
		return
	}
	month := strings.TrimSpace(query.Get("month"))
	if month != "" && !monthPattern.MatchString(month) {
		httpx.WriteError(w, r, httpx.BadRequest("month must be YYYY-MM"), h.log)
		return
	}
	// From the verified session, never from the client: the product audits it.
	op := federation.Operator{ID: principal.Subject, Capability: string(auth.CapBilling), Token: principal.OperatorToken}
	out, err := h.svc.Get(r.Context(), op, strings.TrimSpace(query.Get("source")), month)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpx.WriteData(w, r, http.StatusOK, out, h.log)
}

// fail maps a failed federated call onto a status and a sentence: 501 not
// wired or not mounted, 400 the caller's mistake, 503 unreachable or refused.
// The product's code is mapped, never its free text.
func (h *Handler) fail(w http.ResponseWriter, r *http.Request, err error) {
	h.log.ErrorContext(r.Context(), "tenantusage: read failed", "error", err)

	switch {
	case errors.Is(err, service.ErrNotInstrumented):
		httpx.WriteError(w, r, httpx.NotImplemented("no product serves tenant usage in this deployment"), h.log)
		return
	case errors.Is(err, service.ErrSourceRequired), errors.Is(err, service.ErrUnknownSource):
		httpx.WriteError(w, r, httpx.BadRequest(err.Error()), h.log)
		return
	case errors.Is(err, federation.ErrProductNotConfigured):
		httpx.WriteError(w, r, httpx.NotImplemented("this deployment cannot reach that product"), h.log)
		return
	}

	status, hasStatus := federation.StatusOf(err)
	code, _ := federation.ErrorCode(err)
	switch {
	case code == "invalid_month":
		httpx.WriteError(w, r, httpx.BadRequest("the product rejected the month"), h.log)
	case hasStatus && code == "" && status == http.StatusNotFound:
		// A bare 404 is a route the product has not mounted.
		httpx.WriteError(w, r, httpx.NotImplemented("the product does not serve tenant usage"), h.log)
	case hasStatus && code == "":
		httpx.WriteError(w, r, httpx.ExternalService("the product could not read tenant usage"), h.log)
	case hasStatus:
		httpx.WriteError(w, r, httpx.ExternalService("the product refused this request: "+code), h.log)
	default:
		// Never reached the product, or answered unreadably. Not err.Error():
		// transport text carries hostnames.
		httpx.WriteError(w, r, httpx.Unavailable("the product could not be reached"), h.log)
	}
}
