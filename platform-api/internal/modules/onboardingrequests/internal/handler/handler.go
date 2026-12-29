// Package handler serves the onboarding-requests routes.
package handler

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/onboardingrequests/internal/service"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/federation"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/httpx"
)

var idPattern = regexp.MustCompile(`^[0-9a-fA-F-]{36}$`)

// statuses filter the queue; staffStatuses are the moves staff may make. Only the store owner
// (or the product's 7-day auto-approve) completes a request or asks for changes.
var (
	statuses      = map[string]bool{"requested": true, "in_progress": true, "ready_for_review": true, "changes_requested": true, "completed": true}
	staffStatuses = map[string]bool{"requested": true, "in_progress": true, "ready_for_review": true}
)

type Handler struct {
	svc *service.Service
	log *slog.Logger
}

func New(svc *service.Service, log *slog.Logger) *Handler { return &Handler{svc: svc, log: log} }

// Route is one mounted route and the capability it demands.
type Route struct {
	Method     string
	Pattern    string
	Capability auth.Capability
	handler    func(*Handler) http.HandlerFunc
}

// RouteTable names every route's capability: reads need support, file access and writes need respond.
var RouteTable = []Route{
	{http.MethodGet, "/v1/onboarding-requests", auth.CapSupport, func(h *Handler) http.HandlerFunc { return h.list }},
	{http.MethodGet, "/v1/onboarding-requests/ai-usage", auth.CapSupport, func(h *Handler) http.HandlerFunc { return h.aiUsage }},
	{http.MethodGet, "/v1/onboarding-requests/{id}", auth.CapSupport, func(h *Handler) http.HandlerFunc { return h.detail }},
	{http.MethodGet, "/v1/onboarding-requests/{id}/files/{fileId}/download", auth.CapRespond, func(h *Handler) http.HandlerFunc { return h.download }},
	{http.MethodPost, "/v1/onboarding-requests/{id}/status", auth.CapRespond, func(h *Handler) http.HandlerFunc { return h.status }},
	{http.MethodPost, "/v1/onboarding-requests/{id}/ai-runs", auth.CapRespond, func(h *Handler) http.HandlerFunc { return h.aiRuns }},
}

func (h *Handler) Routes(mux *http.ServeMux, verifier *auth.Verifier, development bool) {
	for _, r := range RouteTable {
		pattern := r.Pattern
		next := auth.RequireCapability(r.Capability, h.log, r.handler(h))
		if development {
			pattern = "/v1/development" + strings.TrimPrefix(pattern, "/v1")
			next = auth.RequireCapability(auth.CapPlatform, h.log, next)
		}
		mux.Handle(r.Method+" "+pattern, auth.Authenticate(verifier, h.log, next))
	}
}

func (h *Handler) operator(w http.ResponseWriter, r *http.Request, c auth.Capability) (federation.Operator, bool) {
	p, ok := auth.FromContext(r.Context())
	if !ok {
		httpx.WriteError(w, r, httpx.Unauthorized("no principal on an authenticated route"), h.log)
		return federation.Operator{}, false
	}
	return federation.Operator{ID: p.Subject, Capability: string(c), Token: p.OperatorToken}, true
}

func (h *Handler) list(w http.ResponseWriter, r *http.Request) {
	op, ok := h.operator(w, r, auth.CapSupport)
	if !ok {
		return
	}
	q := r.URL.Query()
	if err := httpx.RejectUnknownParameters(q, []string{"source", "status", "page"}); err != nil {
		httpx.WriteError(w, r, err, h.log)
		return
	}
	if st := q.Get("status"); st != "" && !statuses[st] {
		httpx.WriteError(w, r, httpx.BadRequest("status must be requested, in_progress, ready_for_review, changes_requested or completed"), h.log)
		return
	}
	out, err := h.svc.List(r.Context(), op, strings.TrimSpace(q.Get("source")), q.Get("status"), q.Get("page"))
	if err != nil {
		// A collection has no request ID. A 404 here means the product lacks the route.
		if status, ok := service.ProductStatus(err); ok && status == http.StatusNotFound {
			httpx.WriteError(w, r, httpx.NotImplemented("the product has no onboarding queue endpoint"), h.log)
			return
		}
		h.fail(w, r, err)
		return
	}
	httpx.WriteData(w, r, http.StatusOK, out, h.log)
}

// aiUsage is the product's AI setup spend over the last N days (1-90; the product defaults to 30).
func (h *Handler) aiUsage(w http.ResponseWriter, r *http.Request) {
	op, ok := h.operator(w, r, auth.CapSupport)
	if !ok {
		return
	}
	q := r.URL.Query()
	if err := httpx.RejectUnknownParameters(q, []string{"source", "days"}); err != nil {
		httpx.WriteError(w, r, err, h.log)
		return
	}
	days := q.Get("days")
	if n, err := strconv.Atoi(days); days != "" && (err != nil || n < 1 || n > 90) {
		httpx.WriteError(w, r, httpx.BadRequest("days must be a whole number from 1 to 90"), h.log)
		return
	}
	out, err := h.svc.AIUsage(r.Context(), op, strings.TrimSpace(q.Get("source")), days)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpx.WriteData(w, r, http.StatusOK, out, h.log)
}

func (h *Handler) ids(w http.ResponseWriter, r *http.Request, names ...string) ([]string, bool) {
	if err := httpx.RejectUnknownParameters(r.URL.Query(), []string{"source"}); err != nil {
		httpx.WriteError(w, r, err, h.log)
		return nil, false
	}
	out := make([]string, 0, len(names))
	for _, n := range names {
		v := r.PathValue(n)
		if !idPattern.MatchString(v) {
			httpx.WriteError(w, r, httpx.BadRequest(n+" must be a UUID"), h.log)
			return nil, false
		}
		out = append(out, v)
	}
	return out, true
}

func (h *Handler) detail(w http.ResponseWriter, r *http.Request) {
	op, ok := h.operator(w, r, auth.CapSupport)
	if !ok {
		return
	}
	ids, ok := h.ids(w, r, "id")
	if !ok {
		return
	}
	out, err := h.svc.Detail(r.Context(), op, strings.TrimSpace(r.URL.Query().Get("source")), ids[0])
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpx.WriteData(w, r, http.StatusOK, out, h.log)
}

func (h *Handler) download(w http.ResponseWriter, r *http.Request) {
	op, ok := h.operator(w, r, auth.CapRespond)
	if !ok {
		return
	}
	ids, ok := h.ids(w, r, "id", "fileId")
	if !ok {
		return
	}
	out, err := h.svc.Download(r.Context(), op, strings.TrimSpace(r.URL.Query().Get("source")), ids[0], ids[1])
	if err != nil {
		h.fail(w, r, err)
		return
	}
	// A signed link must never be cached by an intermediary.
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteData(w, r, http.StatusOK, out, h.log)
}

type statusBody struct {
	Status    string `json:"status"`
	StaffNote string `json:"staff_note"`
	Assignee  string `json:"assignee"`
}

func (h *Handler) status(w http.ResponseWriter, r *http.Request) {
	op, ok := h.operator(w, r, auth.CapRespond)
	if !ok {
		return
	}
	ids, ok := h.ids(w, r, "id")
	if !ok {
		return
	}
	key := strings.TrimSpace(r.Header.Get("Idempotency-Key"))
	if key == "" {
		httpx.WriteError(w, r, httpx.BadRequest("an Idempotency-Key header is required"), h.log)
		return
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, 16<<10))
	var b statusBody
	if err != nil || json.Unmarshal(raw, &b) != nil || !staffStatuses[b.Status] {
		httpx.WriteError(w, r, httpx.BadRequest("body must carry status requested, in_progress or ready_for_review"), h.log)
		return
	}
	body, _ := json.Marshal(b)
	out, err := h.svc.SetStatus(r.Context(), op, strings.TrimSpace(r.URL.Query().Get("source")), ids[0], body, key)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpx.WriteData(w, r, http.StatusOK, out, h.log)
}

type aiRunsBody struct {
	Runs int    `json:"runs"`
	Note string `json:"note"`
}

// aiRuns gives the request's store more AI setup runs (1 to 10).
func (h *Handler) aiRuns(w http.ResponseWriter, r *http.Request) {
	op, ok := h.operator(w, r, auth.CapRespond)
	if !ok {
		return
	}
	ids, ok := h.ids(w, r, "id")
	if !ok {
		return
	}
	key := strings.TrimSpace(r.Header.Get("Idempotency-Key"))
	if key == "" {
		httpx.WriteError(w, r, httpx.BadRequest("an Idempotency-Key header is required"), h.log)
		return
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, 16<<10))
	var b aiRunsBody
	if err != nil || json.Unmarshal(raw, &b) != nil || b.Runs < 1 || b.Runs > 10 || len(b.Note) > 2000 {
		httpx.WriteError(w, r, httpx.BadRequest("body must carry runs from 1 to 10"), h.log)
		return
	}
	body, _ := json.Marshal(b)
	out, err := h.svc.GrantAIRuns(r.Context(), op, strings.TrimSpace(r.URL.Query().Get("source")), ids[0], body, key)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpx.WriteData(w, r, http.StatusOK, out, h.log)
}

func (h *Handler) fail(w http.ResponseWriter, r *http.Request, err error) {
	h.log.ErrorContext(r.Context(), "onboardingrequests: call failed", "error", err)
	switch {
	case errors.Is(err, service.ErrNotInstrumented):
		httpx.WriteError(w, r, httpx.NotImplemented("no product serves onboarding requests in this deployment"), h.log)
		return
	case errors.Is(err, service.ErrSourceRequired), errors.Is(err, service.ErrUnknownSource):
		httpx.WriteError(w, r, httpx.BadRequest(err.Error()), h.log)
		return
	case errors.Is(err, federation.ErrProductNotConfigured):
		httpx.WriteError(w, r, httpx.NotImplemented("this deployment cannot reach that product"), h.log)
		return
	case errors.Is(err, service.ErrUnreadable):
		httpx.WriteError(w, r, httpx.ExternalService("the product answered with an unreadable body"), h.log)
		return
	}
	if st, ok := service.ProductStatus(err); ok {
		switch st {
		case http.StatusNotFound:
			httpx.WriteError(w, r, httpx.NotFound("the request or file was not found"), h.log)
		case http.StatusConflict:
			httpx.WriteError(w, r, httpx.Conflict("the request cannot move to that status"), h.log)
		case http.StatusForbidden:
			httpx.WriteError(w, r, httpx.Forbidden("file access has ended for this request"), h.log)
		default:
			httpx.WriteError(w, r, httpx.BadRequest("the product rejected the request"), h.log)
		}
		return
	}
	if _, has := federation.StatusOf(err); has {
		httpx.WriteError(w, r, httpx.ExternalService("the product could not complete the request"), h.log)
		return
	}
	httpx.WriteError(w, r, httpx.Unavailable("the product could not be reached"), h.log)
}
