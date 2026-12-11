// Package handler is the site module's HTTP surface: parsing, the capability
// gate, and the mapping from a failure to a status code.
package handler

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"strings"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/site/internal/domain"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/site/internal/service"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/httpx"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/idempotency"
)

// maxBodyBytes bounds a request: a 10,000-character message is at most 40 KB
// of UTF-8, and this guard exists to stop a stream, not to speak for the
// domain's own limit.
const maxBodyBytes = 128 << 10

const (
	opContact   = "site.contact"
	opWaitlist  = "site.waitlist"
	defaultSite = "https://tesserix.app"
)

// Handler serves the module's routes.
type Handler struct {
	svc        *service.Service
	log        *slog.Logger
	siteOrigin string
}

func New(svc *service.Service, log *slog.Logger, siteOrigin string) *Handler {
	siteOrigin = strings.TrimRight(strings.TrimSpace(siteOrigin), "/")
	if siteOrigin == "" {
		siteOrigin = defaultSite
	}
	return &Handler{svc: svc, log: log, siteOrigin: siteOrigin}
}

// Route is one of the module's paths.
type Route struct {
	Method  string
	Pattern string
	Write   bool
	handler func(*Handler) http.HandlerFunc
}

// RouteTable is every route, and the only place they are declared: all three
// need `site-intake`, and the capability test ranges over this table so a route
// added here without a case turns the suite red.
var RouteTable = []Route{
	{Method: http.MethodPost, Pattern: "/v1/site/contact", Write: true,
		handler: func(h *Handler) http.HandlerFunc { return h.contact }},
	{Method: http.MethodPost, Pattern: "/v1/site/waitlist", Write: true,
		handler: func(h *Handler) http.HandlerFunc { return h.subscribe }},
	{Method: http.MethodGet, Pattern: "/v1/site/waitlist/unsubscribe", Write: true,
		handler: func(h *Handler) http.HandlerFunc { return h.unsubscribe }},
}

// Routes registers the module's paths. The capability is `site-intake` alone:
// held by the site's service principal, never an operator, and deliberately not
// `crm`, so a form handler can file a lead and cannot read the CRM.
func (h *Handler) Routes(mux *http.ServeMux, verifier *auth.Verifier) {
	for _, route := range RouteTable {
		mux.Handle(route.Method+" "+route.Pattern,
			auth.Authenticate(verifier, h.log, auth.RequireCapability(auth.CapSiteIntake, h.log, route.handler(h))))
	}
}

func (h *Handler) contact(w http.ResponseWriter, r *http.Request) {
	principal, body, ok := h.begin(w, r)
	if !ok {
		return
	}
	var in domain.ContactInput
	if err := decode(body, &in); err != nil {
		h.fail(w, r, err)
		return
	}
	c, err := domain.ParseContact(in)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	key, err := readKey(r, principal, opContact, body)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	written, err := h.svc.Contact(r.Context(), principal.Subject, c, key)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpx.WriteData(w, r, written.Status, written.Body, h.log)
}

func (h *Handler) subscribe(w http.ResponseWriter, r *http.Request) {
	principal, body, ok := h.begin(w, r)
	if !ok {
		return
	}
	var in domain.WaitlistInput
	if err := decode(body, &in); err != nil {
		h.fail(w, r, err)
		return
	}
	sub, err := domain.ParseWaitlist(in)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	key, err := readKey(r, principal, opWaitlist, body)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	written, err := h.svc.Subscribe(r.Context(), principal.Subject, sub, key)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpx.WriteData(w, r, written.Status, written.Body, h.log)
}

var uuidShape = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// unsubscribe answers an HTML page rather than the envelope: the link is opened
// by a person in a mail client. The token is the whole authorisation, as in
// apps/web, and a per-subscription random UUID.
func (h *Handler) unsubscribe(w http.ResponseWriter, r *http.Request) {
	principal, ok := auth.FromContext(r.Context())
	if !ok {
		h.fail(w, r, httpx.Internal("request failed"))
		return
	}
	token := strings.TrimSpace(r.URL.Query().Get("token"))
	if token == "" {
		h.page(w, "Link incomplete",
			"That unsubscribe link is missing its token. Please use the link from the email exactly as it appears.", http.StatusBadRequest)
		return
	}
	err := service.ErrUnknownToken
	if uuidShape.MatchString(token) { // a malformed token is an unknown one, not a database error
		err = h.svc.Unsubscribe(r.Context(), principal.Subject, token)
	}
	switch {
	case errors.Is(err, service.ErrUnknownToken):
		h.page(w, "Nothing to unsubscribe",
			"This link is no longer valid. You may have already unsubscribed, in which case there is nothing more to do.", http.StatusNotFound)
	case err != nil:
		h.log.ErrorContext(r.Context(), "unsubscribe failed", slog.Any("error", err))
		h.page(w, "Something went wrong",
			"We couldn't process that just now. Please try the link again shortly.", http.StatusInternalServerError)
	default:
		h.page(w, "You're unsubscribed",
			"We won't email you about this product again. You can rejoin from the product page any time.", http.StatusOK)
	}
}

func (h *Handler) page(w http.ResponseWriter, title, message string, status int) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	_, _ = fmt.Fprintf(w, pageHTML, title, title, message, h.siteOrigin)
}

// pageHTML is apps/web's unsubscribe page, verbatim. Every interpolated value
// is a constant of this file or the configured origin.
const pageHTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>%s · Tesserix</title>
<style>
  :root { color-scheme: light dark; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    background: #fff; color: #111;
    font: 16px/1.6 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  }
  main { max-width: 32rem; padding: 2rem; text-align: center; }
  h1 { font-size: 1.5rem; font-weight: 600; letter-spacing: -0.02em; margin: 0 0 .5rem; }
  p { color: #555; margin: 0 0 1.5rem; }
  a { color: #111; text-underline-offset: 3px; }
  @media (prefers-color-scheme: dark) {
    body { background: #0b0b0c; color: #f5f5f5; }
    p { color: #a1a1a1; }
    a { color: #f5f5f5; }
  }
</style>
</head>
<body>
  <main>
    <h1>%s</h1>
    <p>%s</p>
    <a href="%s/">Back to Tesserix</a>
  </main>
</body>
</html>`

// begin recovers the principal and reads the body once: it is decoded and
// digested for the idempotency key, and a decoder would consume the stream.
func (h *Handler) begin(w http.ResponseWriter, r *http.Request) (*auth.Principal, []byte, bool) {
	principal, ok := auth.FromContext(r.Context())
	if !ok {
		h.fail(w, r, httpx.Internal("request failed"))
		return nil, nil, false
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBodyBytes))
	if err != nil {
		h.fail(w, r, httpx.BadRequest("the request body could not be read"))
		return nil, nil, false
	}
	return principal, body, true
}

func readKey(r *http.Request, principal *auth.Principal, operation string, body []byte) (*idempotency.Key, error) {
	key, asked, err := idempotency.FromRequest(r, principal.Subject, operation, body)
	if err != nil || !asked {
		return nil, err
	}
	return &key, nil
}

// decode parses the body. Unknown fields are ignored, as the site's zod
// schemas do, so a form that grows a field does not start failing.
func decode(body []byte, into any) error {
	if len(body) == 0 {
		return httpx.BadRequest("Invalid JSON body")
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	if err := dec.Decode(into); err != nil {
		return httpx.BadRequest("Invalid JSON body")
	}
	// Trailing data is not a JSON body (JSON.parse refuses it), and a null for
	// a string field is a type error in zod, not an empty string.
	var rest json.RawMessage
	if err := dec.Decode(&rest); err != io.EOF {
		return httpx.BadRequest("Invalid JSON body")
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(body, &fields); err != nil {
		return httpx.BadRequest("Invalid JSON body")
	}
	for _, v := range fields {
		if string(bytes.TrimSpace(v)) == "null" {
			return httpx.BadRequest("Invalid JSON body")
		}
	}
	return nil
}

func (h *Handler) fail(w http.ResponseWriter, r *http.Request, err error) {
	var envelope httpx.Error
	switch {
	case errors.As(err, &envelope):
	case errors.Is(err, domain.ErrInvalid):
		envelope = httpx.BadRequest(strings.TrimPrefix(err.Error(), domain.ErrInvalid.Error()+": "))
	case errors.Is(err, idempotency.ErrInvalidKey):
		envelope = httpx.BadRequest("the " + idempotency.Header + " header is not usable")
	case errors.Is(err, idempotency.ErrKeyReused):
		envelope = httpx.Conflict("this " + idempotency.Header + " was already used for a different request")
	default:
		envelope = httpx.Internal("request failed")
	}
	level := slog.LevelWarn
	if envelope.StatusCode >= http.StatusInternalServerError {
		level = slog.LevelError
	}
	h.log.Log(r.Context(), level, "request failed",
		slog.Any("error", err), slog.String("path", r.URL.Path), slog.Int("status", envelope.StatusCode))
	httpx.WriteError(w, r, envelope, h.log)
}
