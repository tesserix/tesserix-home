// Package handler is the catalog module's HTTP surface.
//
// Unlike every other module it does not answer in the platform envelope: the
// bodies are the console routes' own, because mark8ly pins to them.
package handler

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strings"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/catalog/internal/service"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
)

// Handler serves the module's routes.
type Handler struct {
	svc *service.Service
	log *slog.Logger
}

func New(svc *service.Service, log *slog.Logger) *Handler { return &Handler{svc: svc, log: log} }

// Route is one of the module's paths.
type Route struct {
	Method     string
	Pattern    string
	Write      bool
	Capability auth.Capability
	handler    func(*Handler) http.HandlerFunc
}

// RouteTable is every route, and the only place they are declared, so the
// capability test can range over it and fail on a route it has no case for.
var RouteTable = []Route{
	{Method: http.MethodGet, Pattern: "/v1/plan-catalog", Capability: auth.CapReadPlanCatalog,
		handler: func(h *Handler) http.HandlerFunc { return h.serve(h.svc.PlanCatalog, "plan catalog") }},
	{Method: http.MethodGet, Pattern: "/v1/promo-catalog", Capability: auth.CapReadPromoCatalog,
		handler: func(h *Handler) http.HandlerFunc { return h.serve(h.svc.PromoCatalog, "promo catalog") }},
}

// Routes registers the module's paths. Authentication runs first, then the
// capability, then mode validation: an unauthenticated request with a bad mode
// is a 401, as on the console.
func (h *Handler) Routes(mux *http.ServeMux, verifier *auth.Verifier) {
	for _, route := range RouteTable {
		mux.Handle(route.Method+" "+route.Pattern,
			auth.Authenticate(verifier, h.log, auth.RequireCapability(route.Capability, h.log, route.handler(h))))
	}
}

type errorBody struct {
	Error   string `json:"error"`
	Message string `json:"message,omitempty"`
}

func (h *Handler) serve(read func(context.Context, string, string) (service.Doc, error), what string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		mode := r.URL.Query().Get("mode")
		if mode != "test" && mode != "live" {
			h.write(w, http.StatusBadRequest, errorBody{"invalid_mode",
				"mode must be one of: " + strings.Join(service.Modes, ", ")})
			return
		}
		doc, err := read(r.Context(), mode, r.Header.Get("If-None-Match"))
		switch {
		case errors.Is(err, service.ErrNotPublished):
			h.write(w, http.StatusNotFound, errorBody{"not_published",
				`mode "` + mode + `" has never been published`})
			return
		case err != nil:
			// The client learns nothing but "unavailable": this crosses into
			// another product's runtime path. The cause is for the log.
			h.log.ErrorContext(r.Context(), "failed to read the "+what, slog.String("mode", mode), slog.Any("error", err))
			h.write(w, http.StatusInternalServerError, errorBody{Error: "unavailable"})
			return
		}
		w.Header().Set("ETag", doc.ETag)
		w.Header().Set("Cache-Control", "no-cache")
		if doc.NotModified {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		h.write(w, http.StatusOK, doc.Body)
	}
}

func (h *Handler) write(w http.ResponseWriter, status int, body any) {
	encoded, err := service.Marshal(body)
	if err != nil {
		h.log.Error("encoding a catalog response failed", slog.Any("error", err))
		status, encoded = http.StatusInternalServerError, []byte(`{"error":"unavailable"}`)
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(encoded)
}
