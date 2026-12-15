// Package handler is the delivery module's HTTP surface.
//
//	GET  /v1/delivery/outbox                      background jobs
//	POST /v1/delivery/outbox/{id}/requeue         retry one
//	POST /v1/delivery/outbox/{id}/dead-letter     give one up, with a reason
//	POST /v1/delivery/outbox/requeue              retry up to 100
//	GET  /v1/delivery/email-sends                 emails sent
//
// Every route names its product with `?source=<slug>`, the same axis the email
// templates module uses, so a second product joins by declaration.
//
// Every route is `platform`: retrying a job is the same authority as reading
// it, and it is what mark8ly's middleware checks. Nothing here logs a request
// body or a row — email-sends rows carry recipient addresses.
package handler

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/delivery/internal/service"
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

// Route is one of the module's paths. Write marks a body-carrying route that
// requires an Idempotency-Key.
type Route struct {
	Method  string
	Pattern string
	Write   bool
	handler func(*Handler) http.HandlerFunc
}

// RouteTable is every route, and the only place they are declared;
// capability_test ranges over it.
var RouteTable = []Route{
	{Method: http.MethodGet, Pattern: "/v1/delivery/outbox",
		handler: func(h *Handler) http.HandlerFunc { return h.outbox }},
	{Method: http.MethodPost, Pattern: "/v1/delivery/outbox/{id}/requeue", Write: true,
		handler: func(h *Handler) http.HandlerFunc { return h.requeue }},
	{Method: http.MethodPost, Pattern: "/v1/delivery/outbox/{id}/dead-letter", Write: true,
		handler: func(h *Handler) http.HandlerFunc { return h.deadLetter }},
	{Method: http.MethodPost, Pattern: "/v1/delivery/outbox/requeue", Write: true,
		handler: func(h *Handler) http.HandlerFunc { return h.requeueMany }},
	{Method: http.MethodGet, Pattern: "/v1/delivery/email-sends",
		handler: func(h *Handler) http.HandlerFunc { return h.emailSends }},
}

// Accepted query parameters. Anything else is a 400: a filter that silently
// did nothing would show a wrong list as a right one.
var (
	outboxFilters = []string{"status", "event_type", "tenant_id", "older_than_minutes", "since_hours", "page", "limit"}
	emailFilters  = []string{"status", "kind", "tenant_id", "from", "to", "stuck_minutes", "page", "limit"}
	writeParams   = []string{"source"}
)

const (
	maxBodyBytes = 1 << 16
	// maxLimit is this surface's page cap; mark8ly allows 500 on the outbox.
	maxLimit      = 200
	maxReasonLen  = 500
	maxBulkIDs    = 100
	sourceParam   = "source"
	idempotencyHd = "Idempotency-Key"
)

// Routes mounts the table behind its gates.
func (h *Handler) Routes(mux *http.ServeMux, verifier *auth.Verifier) {
	for _, r := range RouteTable {
		mux.Handle(r.Method+" "+r.Pattern, auth.Authenticate(verifier, h.log,
			auth.RequireCapability(auth.CapPlatform, h.log, r.handler(h))))
	}
}

func (h *Handler) outbox(w http.ResponseWriter, r *http.Request) {
	op, source, filters, ok := h.beginList(w, r, outboxFilters)
	if !ok {
		return
	}
	page, err := h.svc.Outbox(r.Context(), op, source, filters)
	if err != nil {
		h.fail(w, r, "list jobs", err)
		return
	}
	httpx.WriteData(w, r, http.StatusOK, page, h.log)
}

func (h *Handler) emailSends(w http.ResponseWriter, r *http.Request) {
	op, source, filters, ok := h.beginList(w, r, emailFilters)
	if !ok {
		return
	}
	page, err := h.svc.EmailSends(r.Context(), op, source, filters)
	if err != nil {
		h.fail(w, r, "list emails", err)
		return
	}
	httpx.WriteData(w, r, http.StatusOK, page, h.log)
}

func (h *Handler) requeue(w http.ResponseWriter, r *http.Request) {
	op, source, key, body, ok := h.beginWrite(w, r)
	if !ok {
		return
	}
	// Empty or `{}` and nothing else: a field here would be one the product
	// never sees, which is a caller with a wrong model of the route.
	if len(bytes.TrimSpace(body)) > 0 {
		var none struct{}
		if err := decode(body, &none); err != nil {
			httpx.WriteError(w, r, err, h.log)
			return
		}
	}
	out, err := h.svc.Requeue(r.Context(), op, source, r.PathValue("id"), key)
	if err != nil {
		h.fail(w, r, "requeue", err)
		return
	}
	httpx.WriteData(w, r, http.StatusOK, out, h.log)
}

func (h *Handler) deadLetter(w http.ResponseWriter, r *http.Request) {
	op, source, key, body, ok := h.beginWrite(w, r)
	if !ok {
		return
	}
	var in struct {
		Reason string `json:"reason"`
	}
	if err := decode(body, &in); err != nil {
		httpx.WriteError(w, r, err, h.log)
		return
	}
	reason := strings.TrimSpace(in.Reason)
	if reason == "" || len([]rune(reason)) > maxReasonLen {
		httpx.WriteError(w, r, httpx.BadRequest("reason is required and must be 1–500 characters"), h.log)
		return
	}
	out, err := h.svc.DeadLetter(r.Context(), op, source, r.PathValue("id"), reason, key)
	if err != nil {
		h.fail(w, r, "give up", err)
		return
	}
	httpx.WriteData(w, r, http.StatusOK, out, h.log)
}

func (h *Handler) requeueMany(w http.ResponseWriter, r *http.Request) {
	op, source, key, body, ok := h.beginWrite(w, r)
	if !ok {
		return
	}
	var in struct {
		IDs []string `json:"ids"`
	}
	if err := decode(body, &in); err != nil {
		httpx.WriteError(w, r, err, h.log)
		return
	}
	if len(in.IDs) == 0 || len(in.IDs) > maxBulkIDs {
		httpx.WriteError(w, r, httpx.BadRequest("ids must hold 1–100 job ids"), h.log)
		return
	}
	// Each id is checked here because the product takes them in a body, where
	// nothing else would: one bad id must not reach it inside a batch.
	for _, id := range in.IDs {
		if !service.ValidID(id) {
			httpx.WriteError(w, r, httpx.BadRequest("ids holds a malformed job id"), h.log)
			return
		}
	}
	out, err := h.svc.RequeueMany(r.Context(), op, source, in.IDs, key)
	if err != nil {
		h.fail(w, r, "bulk requeue", err)
		return
	}
	httpx.WriteData(w, r, http.StatusOK, out, h.log)
}

// beginList resolves the operator, rejects unknown parameters, and returns the
// filters to forward — everything but `source`, with the limit capped.
func (h *Handler) beginList(w http.ResponseWriter, r *http.Request, filters []string) (federation.Operator, string, url.Values, bool) {
	op, ok := h.operator(w, r)
	if !ok {
		return federation.Operator{}, "", nil, false
	}
	query := r.URL.Query()
	if err := httpx.RejectUnknownParameters(query, append([]string{sourceParam}, filters...)); err != nil {
		httpx.WriteError(w, r, err, h.log)
		return federation.Operator{}, "", nil, false
	}
	source := strings.TrimSpace(query.Get(sourceParam))
	query.Del(sourceParam)
	// A non-numeric limit is the product's to default, as it does for any bad
	// parameter; only a number past the cap is narrowed.
	if n, err := strconv.Atoi(query.Get("limit")); err == nil && n > maxLimit {
		query.Set("limit", strconv.Itoa(maxLimit))
	}
	return op, source, query, true
}

func (h *Handler) operator(w http.ResponseWriter, r *http.Request) (federation.Operator, bool) {
	principal, ok := auth.FromContext(r.Context())
	if !ok {
		httpx.WriteError(w, r, httpx.Unauthorized("no principal on an authenticated route"), h.log)
		return federation.Operator{}, false
	}
	// From the verified session, never from the client: mark8ly stamps its
	// audit row from it.
	return federation.Operator{ID: principal.Subject, Capability: string(auth.CapPlatform), Token: principal.OperatorToken}, true
}

// beginWrite does what every write needs first: the principal, the only
// parameter a write takes, the caller's idempotency key and the bounded body.
func (h *Handler) beginWrite(w http.ResponseWriter, r *http.Request) (federation.Operator, string, string, []byte, bool) {
	fail := func() (federation.Operator, string, string, []byte, bool) {
		return federation.Operator{}, "", "", nil, false
	}
	op, ok := h.operator(w, r)
	if !ok {
		return fail()
	}
	if err := httpx.RejectUnknownParameters(r.URL.Query(), writeParams); err != nil {
		httpx.WriteError(w, r, err, h.log)
		return fail()
	}
	// Required and never generated: a key invented here would be fresh on every
	// retry, which is the same as none.
	key := strings.TrimSpace(r.Header.Get(idempotencyHd))
	if key == "" {
		httpx.WriteError(w, r, httpx.BadRequest("the Idempotency-Key header is required for this write"), h.log)
		return fail()
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxBodyBytes))
	if err != nil {
		httpx.WriteError(w, r, httpx.BadRequest("the request body could not be read"), h.log)
		return fail()
	}
	return op, strings.TrimSpace(r.URL.Query().Get(sourceParam)), key, body, true
}

// decode parses a body, rejecting fields the struct does not declare.
func decode(body []byte, into any) error {
	if len(body) == 0 {
		return httpx.BadRequest("a request body is required")
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(into); err != nil {
		return httpx.BadRequest("the request body is not the expected JSON")
	}
	return nil
}

// fail maps a failed federated call onto a status and a sentence.
//
// 501 means not wired or not mounted (the console shows it calmly); 503
// Unavailable means unreachable; 503 ExternalService means the product
// answered with a failure. The product's §4.4 code is mapped, never its free
// text. Logged with the id and cause only — never a body or a row.
func (h *Handler) fail(w http.ResponseWriter, r *http.Request, verb string, err error) {
	h.log.ErrorContext(r.Context(), "delivery: "+verb+" failed", "id", r.PathValue("id"), "error", err)

	switch {
	case errors.Is(err, service.ErrNotInstrumented):
		httpx.WriteError(w, r, httpx.NotImplemented(
			"no product serves delivery health in this deployment"), h.log)
		return
	case errors.Is(err, service.ErrSourceRequired), errors.Is(err, service.ErrUnknownSource), errors.Is(err, service.ErrMalformedID):
		httpx.WriteError(w, r, httpx.BadRequest(err.Error()), h.log)
		return
	case errors.Is(err, federation.ErrProductNotConfigured):
		httpx.WriteError(w, r, httpx.NotImplemented("this deployment cannot reach that product"), h.log)
		return
	}

	status, hasStatus := federation.StatusOf(err)
	code, hasCode := federation.ErrorCode(err)

	if hasStatus && !hasCode {
		// A bare 404 is the shape of a route the product has not mounted
		// (mark8ly mounts the writes only when it can attribute them).
		if status == http.StatusNotFound {
			httpx.WriteError(w, r, httpx.NotImplemented("the product does not serve this delivery endpoint"), h.log)
			return
		}
		httpx.WriteError(w, r, httpx.ExternalService("the product could not "+verb), h.log)
		return
	}

	switch code {
	case "not_found":
		httpx.WriteError(w, r, httpx.NotFound("no such job"), h.log)
	case "already_published":
		httpx.WriteError(w, r, httpx.Conflict("already delivered"), h.log)
	case "invalid_id", "reason_required", "invalid_request":
		httpx.WriteError(w, r, httpx.BadRequest("the product rejected the request: "+code), h.log)
	case "":
		// Never reached the product. Not err.Error(): transport text carries
		// hostnames.
		httpx.WriteError(w, r, httpx.Unavailable("the product could not be reached"), h.log)
	default:
		httpx.WriteError(w, r, httpx.ExternalService("the product refused this request: "+code), h.log)
	}
}
