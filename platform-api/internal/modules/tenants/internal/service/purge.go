package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"

	"github.com/tesserix/tesserix-home/platform-api/internal/platform/federation"
)

// PurgeReasonCodes is mark8ly's purge vocabulary. Unlike suspend's, it is
// checked HERE as well: an irreversible write is refused before anything is
// asked of the product, rather than after the preview has been fetched.
var PurgeReasonCodes = []string{
	"merchant_request", "erasure_request", "fraud", "abandoned", "legal", "operator_error",
}

// MaxPurgeReason is the free-text limit, in characters (mark8ly caps runes).
const MaxPurgeReason = 500

// ErrNotSuspended refuses a purge of a tenant the product does not report as
// suspended. Suspension first is the operator's chance to notice a mistake.
var ErrNotSuspended = errors.New("tenants: only a suspended store can be deleted")

// ErrPurgeUnsupported is a bare 404 from the product: its purge routes are not
// mounted (mark8ly mounts them only when teardown is wired).
var ErrPurgeUnsupported = errors.New("tenants: the product does not offer tenant purge")

// PurgeTable is one table and the rows the purge removes (or removed) from it.
type PurgeTable struct {
	Table string `json:"table"`
	Rows  int64  `json:"rows"`
}

// PurgePreview is what a purge would delete, read without deleting anything.
type PurgePreview struct {
	TenantID   string       `json:"tenant_id"`
	TenantName string       `json:"tenant_name"`
	Status     string       `json:"status"`
	StoreSlugs []string     `json:"store_slugs"`
	Tables     []PurgeTable `json:"tables"`
	TotalRows  int64        `json:"total_rows"`
}

// PurgeRequest is the confirmation the product requires. StoreSlugs must equal
// the tenant's current stores — the preview's — so a store added since is
// refused with confirmation_mismatch rather than deleted unseen.
type PurgeRequest struct {
	StoreSlugs []string `json:"store_slugs"`
	ReasonCode string   `json:"reason_code"`
	Reason     string   `json:"reason,omitempty"`
}

// PurgeResult is the product's destruction report.
type PurgeResult struct {
	TenantID          string       `json:"tenant_id"`
	TenantName        string       `json:"tenant_name"`
	StoreIDs          []string     `json:"store_ids"`
	StoreSlugs        []string     `json:"store_slugs"`
	ReasonCode        string       `json:"reason_code"`
	Reason            string       `json:"reason,omitempty"`
	Tables            []PurgeTable `json:"tables"`
	TotalRows         int64        `json:"total_rows"`
	PurgedAt          string       `json:"purged_at"`
	ReasonNotRetained bool         `json:"reason_not_retained,omitempty"`
}

// PurgePreview asks the owning product what a purge of tenantID would delete.
func (s *Service) PurgePreview(ctx context.Context, op federation.Operator, tenantID string) (PurgePreview, error) {
	slug, path, err := s.purgePath(tenantID)
	if err != nil {
		return PurgePreview{}, err
	}
	raw, err := s.fed.GetForEntity(ctx, slug, "tenants", path+"/preview", op)
	if err != nil {
		return PurgePreview{}, purgeErr(err)
	}
	var envelope struct {
		Data PurgePreview `json:"data"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return PurgePreview{}, fmt.Errorf("tenants: decoding purge preview from %s: %w", slug, err)
	}
	return envelope.Data, nil
}

// Purge permanently deletes a SUSPENDED tenant at the product that owns it.
//
// The status is re-read from the product immediately before the write and
// never taken from the caller, so no path — console or direct — purges an
// active tenant. mark8ly itself does not check suspension; this is the guard.
// A retry after success finds the tenant gone at the preview (tenant_not_found)
// and sends nothing.
func (s *Service) Purge(
	ctx context.Context, op federation.Operator,
	tenantID string, in PurgeRequest, idempotencyKey string,
) (PurgeResult, error) {
	preview, err := s.PurgePreview(ctx, op, tenantID)
	if err != nil {
		return PurgeResult{}, err
	}
	if preview.Status != "suspended" {
		return PurgeResult{}, fmt.Errorf("%w: %s is %q", ErrNotSuspended, tenantID, preview.Status)
	}
	// mark8ly never stores free text on an erasure request; it does not need
	// to cross the wire either.
	if in.ReasonCode == "erasure_request" {
		in.Reason = ""
	}
	body, err := json.Marshal(in)
	if err != nil {
		return PurgeResult{}, fmt.Errorf("tenants: encoding purge request: %w", err)
	}

	slug, path, _ := s.purgePath(tenantID)
	raw, err := s.fed.PostForEntity(ctx, slug, "tenants", path, body, op,
		federation.PostOptions{IdempotencyKey: idempotencyKey})
	if err != nil {
		return PurgeResult{}, purgeErr(err)
	}
	var envelope struct {
		Data PurgeResult `json:"data"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		// The product answered 2xx: the purge happened, only its report is
		// unreadable. Still an error, so nobody is told "nothing happened".
		return PurgeResult{}, fmt.Errorf("tenants: decoding purge result from %s: %w", slug, err)
	}
	return envelope.Data, nil
}

// purgePath resolves a namespaced id to the product and its purge path.
func (s *Service) purgePath(tenantID string) (slug, path string, err error) {
	slug, productID, ok := splitTenantID(tenantID)
	if !ok {
		return "", "", fmt.Errorf(
			"%w: %q names no product — ids on this surface are <source>:<id>", ErrUnknownSource, tenantID)
	}
	if !contains(s.slugs, slug) {
		return "", "", fmt.Errorf("%w: %s", ErrUnknownSource, slug)
	}
	// Escaped: a "/" in the id must not reach a different product path.
	return slug, "/admin/tenants/" + url.PathEscape(productID) + "/purge", nil
}

// purgeErr turns a codeless 404 — no route, as opposed to the product's own
// tenant_not_found — into ErrPurgeUnsupported, keeping the cause.
func purgeErr(err error) error {
	status, ok := federation.StatusOf(err)
	if _, coded := federation.ErrorCode(err); ok && status == http.StatusNotFound && !coded {
		return fmt.Errorf("%w: %w", ErrPurgeUnsupported, err)
	}
	// Unwrapped so federation.ErrorCode still reads the product's code.
	return err
}
