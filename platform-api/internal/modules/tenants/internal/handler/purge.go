package handler

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/tenants/internal/service"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/federation"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/httpx"
)

//	GET  /v1/tenants/{id}/purge/preview   what deleting the tenant would remove
//	POST /v1/tenants/{id}/purge           permanently delete a SUSPENDED tenant
//
// Both behind `platform` AND `hard-delete` (see Routes).

// maxPurgeBody caps a purge request: a list of store slugs and two strings.
const maxPurgeBody = 64 << 10

// purgeOperator is the operator as the product sees them on a purge. The
// capability is `hard-delete` because that is what authorised the route, and
// mark8ly records it on its tenant.purged audit row.
func purgeOperator(principal *auth.Principal) federation.Operator {
	return federation.Operator{ID: principal.Subject, Capability: string(auth.CapHardDelete), Token: principal.OperatorToken}
}

func (h *Handler) purgePreview(w http.ResponseWriter, r *http.Request) {
	principal, ok := auth.FromContext(r.Context())
	if !ok {
		httpx.WriteError(w, r, httpx.Unauthorized("no principal on an authenticated route"), h.log)
		return
	}
	if err := httpx.RejectUnknownParameters(r.URL.Query(), []string{}); err != nil {
		httpx.WriteError(w, r, err, h.log)
		return
	}
	tenantID := r.PathValue("id")
	preview, err := h.svc.PurgePreview(r.Context(), purgeOperator(principal), tenantID)
	if err != nil {
		h.writePurgeError(w, r, "preview", tenantID, err)
		return
	}
	httpx.WriteData(w, r, http.StatusOK, preview, h.log)
}

// purgeBody is the wire shape. StoreSlugs is a pointer so an absent list (a
// client that dropped the confirmation) is refused, while [] — a tenant with
// no stores — is not.
type purgeBody struct {
	StoreSlugs *[]string `json:"store_slugs"`
	ReasonCode string    `json:"reason_code"`
	Reason     string    `json:"reason"`
}

func (h *Handler) purge(w http.ResponseWriter, r *http.Request) {
	principal, ok := auth.FromContext(r.Context())
	if !ok {
		httpx.WriteError(w, r, httpx.Unauthorized("no principal on an authenticated route"), h.log)
		return
	}
	// House rule for writes, though mark8ly ignores it on purge: a retry after
	// success is made safe by the preview's tenant_not_found, not by this key.
	key := strings.TrimSpace(r.Header.Get("Idempotency-Key"))
	if key == "" {
		httpx.WriteError(w, r, httpx.BadRequest("the Idempotency-Key header is required for this write"), h.log)
		return
	}

	var in purgeBody
	dec := json.NewDecoder(io.LimitReader(r.Body, maxPurgeBody))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&in); err != nil {
		httpx.WriteError(w, r, httpx.BadRequest("request body is not valid JSON, or carries an unknown field"), h.log)
		return
	}
	if dec.Decode(&struct{}{}) != io.EOF {
		httpx.WriteError(w, r, httpx.BadRequest("request body must be a single JSON object"), h.log)
		return
	}
	if in.StoreSlugs == nil {
		httpx.WriteError(w, r, httpx.BadRequest("store_slugs is required; send [] for a tenant with no stores"), h.log)
		return
	}
	if !slices.Contains(service.PurgeReasonCodes, in.ReasonCode) {
		httpx.WriteError(w, r, httpx.BadRequest(
			"reason_code must be one of: "+strings.Join(service.PurgeReasonCodes, ", ")), h.log)
		return
	}
	if utf8.RuneCountInString(in.Reason) > service.MaxPurgeReason {
		httpx.WriteError(w, r, httpx.BadRequest("reason is longer than 500 characters"), h.log)
		return
	}

	tenantID := r.PathValue("id")
	result, err := h.svc.Purge(r.Context(), purgeOperator(principal), tenantID, service.PurgeRequest{
		StoreSlugs: *in.StoreSlugs, ReasonCode: in.ReasonCode, Reason: in.Reason,
	}, key)
	if err != nil {
		h.writePurgeError(w, r, "purge", tenantID, err)
		return
	}
	h.log.InfoContext(r.Context(), "tenants: tenant purged",
		"tenant", tenantID, "operator", principal.Subject, "reason_code", result.ReasonCode, "total_rows", result.TotalRows)
	httpx.WriteData(w, r, http.StatusOK, result, h.log)
}

// writePurgeError maps a failed preview or purge onto a status the console acts
// on. Each status means one thing so the console can branch on it.
func (h *Handler) writePurgeError(w http.ResponseWriter, r *http.Request, verb, tenantID string, err error) {
	h.log.ErrorContext(r.Context(), "tenants: purge "+verb+" failed", "tenant", tenantID, "error", err)

	switch {
	case errors.Is(err, service.ErrUnknownSource):
		httpx.WriteError(w, r, httpx.BadRequest(err.Error()), h.log)
		return
	case errors.Is(err, service.ErrNotSuspended):
		httpx.WriteError(w, r, httpx.Conflict("only a suspended store can be deleted"), h.log)
		return
	case errors.Is(err, service.ErrPurgeUnsupported):
		httpx.WriteError(w, r, httpx.NotImplemented("mark8ly does not offer store deletion"), h.log)
		return
	}

	code, _ := federation.ErrorCode(err)
	switch code {
	case "confirmation_mismatch":
		httpx.WriteError(w, r, httpx.Conflict("the store changed since the preview — review it again"), h.log)
	case "not_suspended":
		// mark8ly's own check under its teardown lock (mark8ly#1372): unsuspended
		// after our preview. Nothing was deleted, so a refusal, never a 5xx the
		// console would record as an unconfirmed delete.
		httpx.WriteError(w, r, httpx.Conflict("only a suspended store can be deleted"), h.log)
	case "tenant_not_found":
		httpx.WriteError(w, r, httpx.NotFound("no such store (it may already be deleted)"), h.log)
	case "invalid_reason_code", "invalid_request", "invalid_tenant_id":
		httpx.WriteError(w, r, httpx.BadRequest("mark8ly refused the request: "+code), h.log)
	case "purge_incomplete":
		// 502 built here rather than added to the kernel: this is the one
		// answer that means "it happened, and something downstream is still
		// finishing", and no other route says it.
		httpx.WriteError(w, r, httpx.Error{
			Code:       httpx.CodeExternalService,
			Message:    "deleted, but mark8ly's local cleanup is still running; it retries on its own",
			StatusCode: http.StatusBadGateway,
		}, h.log)
	case "purge_unaudited":
		httpx.WriteError(w, r, httpx.Internal("deleted, but mark8ly could not write its audit row"), h.log)
	default:
		// Transport failures, upstream_unavailable and internal_error. Not
		// err.Error(): a transport failure's text carries hostnames.
		httpx.WriteError(w, r, httpx.Unavailable(
			"mark8ly did not complete the store "+verb+" — reload the preview to see the store's current state"), h.log)
	}
}
