// Package service reads a product's per-tenant usage over the federation contract.
package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"slices"
	"strings"

	"github.com/tesserix/tesserix-home/platform-api/internal/platform/federation"
)

const (
	endpoint = "usage"
	path     = "/admin/usage"
)

var (
	// ErrNotInstrumented: no product declares `usage`. 501 rather than an empty
	// list, so "not wired" never reads as "no store used anything".
	ErrNotInstrumented = errors.New("tenantusage: no products serve usage")
	ErrSourceRequired  = errors.New("tenantusage: source is required")
	ErrUnknownSource   = errors.New("tenantusage: unknown source")
)

// Usage is the product's answer, passed through. Tenant rows stay raw: this
// surface adds nothing to them, and typing them here would be a second copy of
// the product's contract free to drift.
type Usage struct {
	Month       string          `json:"month"`
	GeneratedAt string          `json:"generatedAt"`
	Tenants     json.RawMessage `json:"tenants"`
}

// Service proxies a product's usage endpoint.
type Service struct {
	fed   *federation.Client
	slugs []string
	log   *slog.Logger
}

func New(fed *federation.Client, slugs []string, log *slog.Logger) *Service {
	return &Service{fed: fed, slugs: slugs, log: log}
}

// Get reads one month's usage; an empty month is the product's current one.
func (s *Service) Get(ctx context.Context, op federation.Operator, source, month string) (Usage, error) {
	// Ordered: nothing declared outranks a missing source, which outranks an
	// undeclared one.
	switch {
	case len(s.slugs) == 0:
		return Usage{}, ErrNotInstrumented
	case strings.TrimSpace(source) == "":
		return Usage{}, ErrSourceRequired
	case !slices.Contains(s.slugs, source):
		return Usage{}, ErrUnknownSource
	}
	p := path
	if month != "" {
		p += "?" + url.Values{"month": {month}}.Encode()
	}
	// Returned unwrapped so federation.ErrorCode and StatusOf can still read
	// the product's refusal.
	raw, err := s.fed.GetForEndpoint(ctx, source, endpoint, p, op)
	if err != nil {
		return Usage{}, err
	}
	// mark8ly answers bare; an enveloped answer is accepted too.
	var env struct {
		Data *Usage `json:"data"`
		Usage
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		return Usage{}, s.unreadable(source)
	}
	out := env.Usage
	if env.Data != nil {
		out = *env.Data
	}
	if out.Tenants == nil || out.Month == "" {
		return Usage{}, s.unreadable(source)
	}
	return out, nil
}

func (s *Service) unreadable(source string) error {
	s.log.Error("tenantusage: unreadable usage response", "source", source)
	return fmt.Errorf("tenantusage: %s answered usage with an unreadable body", source)
}
