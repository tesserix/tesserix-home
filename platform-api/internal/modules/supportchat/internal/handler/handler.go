// Package handler is the HTTP surface of the support chat module.
package handler

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/domain"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/repository"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/service"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/httpx"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/productscope"
)

const maxBodyBytes = 16 << 10

type Handler struct {
	svc *service.Service
	log *slog.Logger
	// scope maps an attested machine subject to its product; nil resolves nobody.
	scope *productscope.Registry
	// devSubjects are machine subjects whose chats are tagged development; every other machine is production.
	devSubjects map[string]bool
}

func New(svc *service.Service, log *slog.Logger, scope *productscope.Registry, devSubjects []string) *Handler {
	dev := map[string]bool{}
	for _, s := range devSubjects {
		if s = strings.TrimSpace(s); s != "" {
			dev[s] = true
		}
	}
	return &Handler{svc: svc, log: log, scope: scope, devSubjects: dev}
}

// Routes mounts both surfaces. Customer routes take product-chat; operator reads take support, writes add respond.
func (h *Handler) Routes(mux *http.ServeMux, v *auth.Verifier) {
	customer := func(f http.HandlerFunc) http.Handler {
		return auth.Authenticate(v, h.log, auth.RequireCapability(auth.CapProductChat, h.log, f))
	}
	read := func(f http.HandlerFunc) http.Handler {
		return auth.Authenticate(v, h.log, auth.RequireCapability(auth.CapSupport, h.log, f))
	}
	write := func(f http.HandlerFunc) http.Handler {
		return auth.Authenticate(v, h.log, auth.RequireCapability(auth.CapSupport, h.log, auth.RequireCapability(auth.CapRespond, h.log, f)))
	}

	mux.Handle("GET /v1/customer-chats/current", customer(h.customerCurrent))
	mux.Handle("POST /v1/customer-chats", customer(h.customerStart))
	mux.Handle("GET /v1/customer-chats/{id}", customer(h.customerThread))
	mux.Handle("GET /v1/customer-chats/{id}/events", customer(h.customerEvents))
	mux.Handle("POST /v1/customer-chats/{id}/messages", customer(h.customerSend))
	mux.Handle("POST /v1/customer-chats/{id}/typing", customer(h.customerTyping))
	mux.Handle("POST /v1/customer-chats/{id}/close", customer(h.customerClose))

	mux.Handle("POST /v1/customer-chats/{id}/attachments", customer(h.customerUpload))
	mux.Handle("POST /v1/customer-chats/{id}/attachments/{aid}/complete", customer(h.customerAttachment(true)))
	mux.Handle("GET /v1/customer-chats/{id}/attachments/{aid}", customer(h.customerAttachment(false)))
	mux.Handle("GET /v1/customer-chats/{id}/attachments/{aid}/download", customer(h.customerDownload))

	mux.Handle("POST /v1/chats/{id}/attachments", write(h.agentUpload))
	mux.Handle("POST /v1/chats/{id}/attachments/{aid}/complete", write(h.agentAttachment(true)))
	mux.Handle("GET /v1/chats/{id}/attachments/{aid}", read(h.agentAttachment(false)))
	mux.Handle("GET /v1/chats/{id}/attachments/{aid}/download", read(h.operatorDownload))

	mux.Handle("GET /v1/chats", read(h.list))
	mux.Handle("GET /v1/chats/events", read(h.operatorEvents))
	mux.Handle("GET /v1/chats/{id}", read(h.operatorThread))
	mux.Handle("POST /v1/chats/accept-next", write(h.acceptNext))
	mux.Handle("POST /v1/chats/{id}/accept", write(h.accept))
	mux.Handle("POST /v1/chats/{id}/release", write(h.release))
	mux.Handle("POST /v1/chats/{id}/close", write(h.agentClose))
	mux.Handle("POST /v1/chats/{id}/messages", write(h.agentSend))
	mux.Handle("POST /v1/chats/{id}/typing", write(h.agentTyping))
}

func (h *Handler) caller(r *http.Request) (service.Caller, error) {
	p, ok := auth.FromContext(r.Context())
	if !ok {
		return service.Caller{}, httpx.Unauthorized("authentication required")
	}
	product, scoped := h.scope.ProductFor(p.Subject)
	if !scoped {
		h.log.ErrorContext(r.Context(), "a product-support caller resolves to no product", slog.String("subject", p.Subject))
		return service.Caller{}, httpx.Forbidden("this caller is not configured for any product")
	}
	env := domain.EnvProduction
	if h.devSubjects[p.Subject] {
		env = domain.EnvDevelopment
	}
	q := r.URL.Query()
	return service.Caller{
		Product: product, Environment: env, TenantID: q.Get("tenant_id"),
		Customer: service.Customer{ID: q.Get("requester_id"), Name: q.Get("requester_name"), Email: q.Get("requester_email")},
	}, nil
}

// allowEnv gates a development chat or queue behind the platform surface, on the resource and never on what the client claims.
func (h *Handler) allowEnv(w http.ResponseWriter, r *http.Request, env domain.Environment) bool {
	p, ok := auth.FromContext(r.Context())
	if !ok {
		h.fail(w, r, httpx.Unauthorized("authentication required"))
		return false
	}
	if env == domain.EnvDevelopment && !p.Has(auth.CapPlatform) {
		h.fail(w, r, httpx.Forbidden("development chats need platform access"))
		return false
	}
	return true
}

// allowChat resolves the chat's real environment first. An unknown id answers 404 to everyone.
func (h *Handler) allowChat(w http.ResponseWriter, r *http.Request) bool {
	env, err := h.svc.EnvironmentOf(r.Context(), r.PathValue("id"))
	if err != nil {
		h.fail(w, r, err)
		return false
	}
	return h.allowEnv(w, r, env)
}

// agentID is the operator's own subject, never a client-supplied value.
func agentID(r *http.Request, name string) (repository.Agent, error) {
	p, ok := auth.FromContext(r.Context())
	if !ok {
		return repository.Agent{}, httpx.Unauthorized("authentication required")
	}
	return repository.Agent{ID: p.Subject, Name: name}, nil
}

func decode(w http.ResponseWriter, r *http.Request, into any) error {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBodyBytes))
	if err != nil {
		return httpx.BadRequest("the request body could not be read")
	}
	if len(strings.TrimSpace(string(body))) == 0 {
		return nil
	}
	dec := json.NewDecoder(strings.NewReader(string(body)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(into); err != nil {
		return httpx.BadRequest("the request body is not valid for this route")
	}
	return nil
}

func (h *Handler) fail(w http.ResponseWriter, r *http.Request, err error) {
	var env httpx.Error
	conflict := func(code, msg string) httpx.Error {
		return httpx.Error{Code: code, Message: msg, StatusCode: http.StatusConflict}
	}
	switch {
	case errors.As(err, &env):
	case errors.Is(err, service.ErrRefused):
		env = httpx.Validation(strings.TrimPrefix(err.Error(), "refused: "), nil)
	case errors.Is(err, repository.ErrNotFound):
		env = httpx.NotFound("no such chat")
	case errors.Is(err, repository.ErrClosed):
		env = conflict("CHAT_CLOSED", "this chat has ended")
	case errors.Is(err, repository.ErrNotQueued):
		env = conflict("CHAT_NOT_QUEUED", "another agent already took this chat")
	case errors.Is(err, repository.ErrNotActive):
		env = conflict("CHAT_NOT_ACTIVE", "this chat is not in progress")
	case errors.Is(err, repository.ErrNotAssignee):
		env = conflict("NOT_ASSIGNEE", "this chat belongs to another agent")
	case errors.Is(err, repository.ErrAgentAtLimit):
		env = conflict("AGENT_AT_LIMIT", "you already have the maximum number of active chats")
	case errors.Is(err, service.ErrNotConfigured):
		env = httpx.Error{Code: "ATTACHMENTS_DISABLED", Message: "file attachments are not available here", StatusCode: http.StatusNotImplemented}
	case errors.Is(err, repository.ErrTooManyAttachments):
		env = httpx.Validation("a message can carry at most 5 attachments", nil)
	case errors.Is(err, repository.ErrAttachmentNotReady):
		env = httpx.Validation("an attachment is not ready to send; wait for the upload to finish", nil)
	case errors.Is(err, repository.ErrQueueEmpty):
		env = conflict("QUEUE_EMPTY", "nobody is waiting in the queue")
	default:
		h.log.ErrorContext(r.Context(), "support chat request failed", slog.String("path", r.URL.Path), slog.Any("err", err))
		env = httpx.Internal("request failed")
	}
	httpx.WriteError(w, r, env, h.log)
}

func (h *Handler) ok(w http.ResponseWriter, r *http.Request, status int, data any) {
	httpx.WriteData(w, r, status, data, h.log)
}

func intParam(r *http.Request, name string, def int64) (int64, error) {
	v := r.URL.Query().Get(name)
	if v == "" {
		return def, nil
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil {
		return 0, httpx.BadRequest(name + " must be an integer")
	}
	return n, nil
}

func waitParam(r *http.Request) (time.Duration, error) {
	n, err := intParam(r, "wait", 20)
	if err != nil {
		return 0, err
	}
	if n < 0 {
		n = 0
	}
	return time.Duration(n) * time.Second, nil
}

// ---- customer (product machine) ----

func (h *Handler) customerCurrent(w http.ResponseWriter, r *http.Request) {
	c, err := h.caller(r)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	chat, err := h.svc.Current(r.Context(), c)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	if chat == nil {
		h.ok(w, r, http.StatusOK, map[string]any{"chat": nil, "messages": []domain.Message{}})
		return
	}
	t, err := h.svc.CustomerThread(r.Context(), c, chat.ID, 0)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	h.ok(w, r, http.StatusOK, t)
}

type startRequest struct {
	TenantName     string `json:"tenant_name"`
	StoreName      string `json:"store_name"`
	RequesterName  string `json:"requester_name"`
	RequesterEmail string `json:"requester_email"`
	Body           string `json:"body"`
	ClientID       string `json:"client_id"`
}

func (h *Handler) customerStart(w http.ResponseWriter, r *http.Request) {
	c, err := h.caller(r)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	var req startRequest
	if err := decode(w, r, &req); err != nil {
		h.fail(w, r, err)
		return
	}
	c.Customer.Name, c.Customer.Email = req.RequesterName, req.RequesterEmail
	chat, msg, err := h.svc.Start(r.Context(), c, service.StartInput{TenantName: req.TenantName, StoreName: req.StoreName, Body: req.Body, ClientID: req.ClientID})
	if err != nil {
		h.fail(w, r, err)
		return
	}
	h.ok(w, r, http.StatusCreated, map[string]any{"chat": chat, "message": msg})
}

func (h *Handler) customerThread(w http.ResponseWriter, r *http.Request) {
	c, err := h.caller(r)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	after, err := intParam(r, "after_message", 0)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	t, err := h.svc.CustomerThread(r.Context(), c, r.PathValue("id"), after)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	h.ok(w, r, http.StatusOK, t)
}

func (h *Handler) customerEvents(w http.ResponseWriter, r *http.Request) {
	c, err := h.caller(r)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	after, err := intParam(r, "after", -1)
	if err == nil {
		var wait time.Duration
		if wait, err = waitParam(r); err == nil {
			var b service.Batch
			if b, err = h.svc.CustomerWatch(r.Context(), c, r.PathValue("id"), after, wait); err == nil {
				h.ok(w, r, http.StatusOK, b)
				return
			}
		}
	}
	h.fail(w, r, err)
}

type sendRequest struct {
	Body      string `json:"body"`
	ClientID  string `json:"client_id"`
	AgentName string `json:"agent_name"`
	// AttachmentIDs reference uploads already completed through the attachment routes.
	AttachmentIDs []string `json:"attachment_ids"`
}

func (h *Handler) customerSend(w http.ResponseWriter, r *http.Request) {
	c, err := h.caller(r)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	var req sendRequest
	if err := decode(w, r, &req); err != nil {
		h.fail(w, r, err)
		return
	}
	m, err := h.svc.CustomerSend(r.Context(), c, r.PathValue("id"), req.Body, req.ClientID, req.AttachmentIDs...)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	h.ok(w, r, http.StatusCreated, map[string]any{"message": m})
}

type typingRequest struct {
	Typing    bool   `json:"typing"`
	AgentName string `json:"agent_name"`
}

func (h *Handler) customerTyping(w http.ResponseWriter, r *http.Request) {
	c, err := h.caller(r)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	var req typingRequest
	if err := decode(w, r, &req); err != nil {
		h.fail(w, r, err)
		return
	}
	if err := h.svc.CustomerTyping(r.Context(), c, r.PathValue("id"), req.Typing); err != nil {
		h.fail(w, r, err)
		return
	}
	h.ok(w, r, http.StatusOK, map[string]any{"ok": true})
}

func (h *Handler) customerClose(w http.ResponseWriter, r *http.Request) {
	c, err := h.caller(r)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	chat, err := h.svc.CustomerClose(r.Context(), c, r.PathValue("id"))
	if err != nil {
		h.fail(w, r, err)
		return
	}
	h.ok(w, r, http.StatusOK, map[string]any{"chat": chat})
}

// ---- operator (console) ----

func envParam(r *http.Request) domain.Environment {
	return domain.Environment(r.URL.Query().Get("environment"))
}

func (h *Handler) list(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	in := service.ListInput{Environment: envParam(r), Product: q.Get("product"), TenantID: q.Get("tenant_id"), AssigneeID: q.Get("assignee_id")}
	if mine := q.Get("assignee") == "me"; mine {
		p, _ := auth.FromContext(r.Context())
		in.AssigneeID = p.Subject
	}
	for _, s := range strings.Split(q.Get("status"), ",") {
		if s = strings.TrimSpace(s); s != "" {
			st := domain.Status(s)
			if st != domain.StatusQueued && st != domain.StatusActive && st != domain.StatusClosed {
				h.fail(w, r, httpx.Validation("status is not valid", map[string]any{"status": s, "accepted": []string{"queued", "active", "closed"}}))
				return
			}
			in.Statuses = append(in.Statuses, st)
		}
	}
	if in.Environment.Valid() && !h.allowEnv(w, r, in.Environment) {
		return
	}
	res, err := h.svc.List(r.Context(), in)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	h.ok(w, r, http.StatusOK, res)
}

func (h *Handler) operatorThread(w http.ResponseWriter, r *http.Request) {
	if !h.allowChat(w, r) {
		return
	}
	t, err := h.svc.OperatorThread(r.Context(), r.PathValue("id"), 0)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	h.ok(w, r, http.StatusOK, t)
}

func (h *Handler) operatorEvents(w http.ResponseWriter, r *http.Request) {
	if env := envParam(r); env.Valid() && !h.allowEnv(w, r, env) {
		return
	}
	after, err := intParam(r, "after", -1)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	wait, err := waitParam(r)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	a, err := agentID(r, r.URL.Query().Get("agent_name"))
	if err != nil {
		h.fail(w, r, err)
		return
	}
	b, err := h.svc.OperatorWatch(r.Context(), envParam(r), r.URL.Query().Get("product"), after, wait, a)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	h.ok(w, r, http.StatusOK, b)
}

type agentRequest struct {
	AgentName   string `json:"agent_name"`
	Environment string `json:"environment"`
	Product     string `json:"product"`
}

// withAgent decodes an agent-action body and resolves the acting agent from the principal.
func (h *Handler) withAgent(w http.ResponseWriter, r *http.Request, into any, name func() string) (repository.Agent, bool) {
	if err := decode(w, r, into); err != nil {
		h.fail(w, r, err)
		return repository.Agent{}, false
	}
	a, err := agentID(r, name())
	if err != nil {
		h.fail(w, r, err)
		return a, false
	}
	return a, true
}

func (h *Handler) accept(w http.ResponseWriter, r *http.Request) {
	if !h.allowChat(w, r) {
		return
	}
	var req agentRequest
	a, ok := h.withAgent(w, r, &req, func() string { return req.AgentName })
	if !ok {
		return
	}
	chat, err := h.svc.Accept(r.Context(), r.PathValue("id"), a)
	h.respondChat(w, r, chat, err)
}

func (h *Handler) acceptNext(w http.ResponseWriter, r *http.Request) {
	var req agentRequest
	a, ok := h.withAgent(w, r, &req, func() string { return req.AgentName })
	if !ok {
		return
	}
	if env := domain.Environment(req.Environment); env.Valid() && !h.allowEnv(w, r, env) {
		return
	}
	chat, err := h.svc.AcceptNext(r.Context(), domain.Environment(req.Environment), req.Product, a)
	h.respondChat(w, r, chat, err)
}

func (h *Handler) release(w http.ResponseWriter, r *http.Request) {
	if !h.allowChat(w, r) {
		return
	}
	var req agentRequest
	a, ok := h.withAgent(w, r, &req, func() string { return req.AgentName })
	if !ok {
		return
	}
	chat, err := h.svc.Release(r.Context(), r.PathValue("id"), a)
	h.respondChat(w, r, chat, err)
}

func (h *Handler) agentClose(w http.ResponseWriter, r *http.Request) {
	if !h.allowChat(w, r) {
		return
	}
	var req agentRequest
	a, ok := h.withAgent(w, r, &req, func() string { return req.AgentName })
	if !ok {
		return
	}
	chat, err := h.svc.AgentClose(r.Context(), r.PathValue("id"), a)
	h.respondChat(w, r, chat, err)
}

func (h *Handler) respondChat(w http.ResponseWriter, r *http.Request, chat domain.Chat, err error) {
	if err != nil {
		h.fail(w, r, err)
		return
	}
	h.ok(w, r, http.StatusOK, map[string]any{"chat": chat})
}

func (h *Handler) agentSend(w http.ResponseWriter, r *http.Request) {
	if !h.allowChat(w, r) {
		return
	}
	var req sendRequest
	a, ok := h.withAgent(w, r, &req, func() string { return req.AgentName })
	if !ok {
		return
	}
	m, err := h.svc.AgentSend(r.Context(), r.PathValue("id"), req.Body, req.ClientID, a, req.AttachmentIDs...)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	h.ok(w, r, http.StatusCreated, map[string]any{"message": m})
}

func (h *Handler) agentTyping(w http.ResponseWriter, r *http.Request) {
	if !h.allowChat(w, r) {
		return
	}
	var req typingRequest
	a, ok := h.withAgent(w, r, &req, func() string { return req.AgentName })
	if !ok {
		return
	}
	if err := h.svc.AgentTyping(r.Context(), r.PathValue("id"), a, req.Typing); err != nil {
		h.fail(w, r, err)
		return
	}
	h.ok(w, r, http.StatusOK, map[string]any{"ok": true})
}
