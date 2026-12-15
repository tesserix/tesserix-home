// Package service reads and acts on a product's outbox and email sends over
// the federation contract.
package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"regexp"
	"slices"
	"strings"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/delivery/internal/domain"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/federation"
)

// The §3.2 endpoint names, and the product paths they serve. Each is passed to
// federation.ForEndpoint-based calls so a product with several services
// resolves to the one declaring it.
const (
	outboxEndpoint = "outbox"
	emailEndpoint  = "email-sends"
	outboxPath     = "/admin/outbox"
	emailPath      = "/admin/email-sends"
)

// idPattern is what may be interpolated into a product's URL path. A whitelist
// because the id arrives from the caller and the request is signed and
// operator-attributed: a `/` or `..` would aim it at any admin path.
var idPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

var (
	// ErrNotInstrumented: no product declares the endpoint. 501 rather than an
	// empty list, so a deployment that has not declared it is not mistaken for
	// one with nothing stuck.
	ErrNotInstrumented = errors.New("delivery: no products serve this endpoint")
	ErrSourceRequired  = errors.New("delivery: source is required")
	// ErrUnknownSource is refused rather than answered empty, so a typo does
	// not read as "that product has no failures".
	ErrUnknownSource = errors.New("delivery: unknown source")
	ErrMalformedID   = errors.New("delivery: malformed job id")
)

// Service proxies mark8ly's delivery endpoints.
type Service struct {
	fed         *federation.Client
	outboxSlugs []string
	emailSlugs  []string
	log         *slog.Logger
}

// New builds the service. The two slug lists are separate because a product
// declares `outbox` and `email-sends` independently.
func New(fed *federation.Client, outboxSlugs, emailSlugs []string, log *slog.Logger) *Service {
	return &Service{fed: fed, outboxSlugs: outboxSlugs, emailSlugs: emailSlugs, log: log}
}

// Outbox lists background jobs. query holds only the filters to forward.
func (s *Service) Outbox(ctx context.Context, op federation.Operator, source string, query url.Values) (domain.Page, error) {
	return s.list(ctx, op, s.outboxSlugs, outboxEndpoint, outboxPath, source, query)
}

// EmailSends lists emails sent through the product.
func (s *Service) EmailSends(ctx context.Context, op federation.Operator, source string, query url.Values) (domain.Page, error) {
	return s.list(ctx, op, s.emailSlugs, emailEndpoint, emailPath, source, query)
}

// Requeue puts one job back in line.
func (s *Service) Requeue(ctx context.Context, op federation.Operator, source, id, key string) (json.RawMessage, error) {
	return s.write(ctx, op, source, id, "/requeue", nil, key)
}

// DeadLetter gives one job up, recording why.
func (s *Service) DeadLetter(ctx context.Context, op federation.Operator, source, id, reason, key string) (json.RawMessage, error) {
	body, err := json.Marshal(map[string]string{"reason": reason})
	if err != nil {
		return nil, fmt.Errorf("delivery: encoding the dead-letter body: %w", err)
	}
	return s.write(ctx, op, source, id, "/dead-letter", body, key)
}

// RequeueMany retries several jobs. The product answers 200 with a result per
// id, so a partial failure is data here, not an error.
func (s *Service) RequeueMany(ctx context.Context, op federation.Operator, source string, ids []string, key string) (json.RawMessage, error) {
	if err := s.check(s.outboxSlugs, source); err != nil {
		return nil, err
	}
	body, err := json.Marshal(map[string][]string{"ids": ids})
	if err != nil {
		return nil, fmt.Errorf("delivery: encoding the bulk requeue body: %w", err)
	}
	raw, err := s.fed.PostForEndpoint(ctx, source, outboxEndpoint, outboxPath+"/requeue", body, op,
		federation.PostOptions{IdempotencyKey: key})
	if err != nil {
		return nil, err
	}
	return unwrap(raw)
}

func (s *Service) list(ctx context.Context, op federation.Operator, slugs []string, endpoint, path, source string, query url.Values) (domain.Page, error) {
	if err := s.check(slugs, source); err != nil {
		return domain.Page{}, err
	}
	if len(query) > 0 {
		path += "?" + query.Encode()
	}
	// Returned unwrapped so federation.ErrorCode and StatusOf can still read
	// the product's refusal.
	raw, err := s.fed.GetForEndpoint(ctx, source, endpoint, path, op)
	if err != nil {
		return domain.Page{}, err
	}
	var env struct {
		Data       json.RawMessage `json:"data"`
		Pagination json.RawMessage `json:"pagination"`
	}
	if err := json.Unmarshal(raw, &env); err != nil || env.Data == nil {
		// The product answered 2xx with something that is not its list contract.
		s.log.Error("delivery: unreadable list response", "source", source, "endpoint", endpoint)
		return domain.Page{}, fmt.Errorf("delivery: %s answered %s with an unreadable body", source, endpoint)
	}
	return domain.Page{Items: env.Data, Pagination: env.Pagination}, nil
}

func (s *Service) write(ctx context.Context, op federation.Operator, source, id, action string, body []byte, key string) (json.RawMessage, error) {
	if err := s.check(s.outboxSlugs, source); err != nil {
		return nil, err
	}
	if !idPattern.MatchString(id) {
		return nil, ErrMalformedID
	}
	raw, err := s.fed.PostForEndpoint(ctx, source, outboxEndpoint, outboxPath+"/"+url.PathEscape(id)+action, body, op,
		federation.PostOptions{IdempotencyKey: key})
	if err != nil {
		return nil, err
	}
	return unwrap(raw)
}

// check is ordered: nothing declared outranks a missing source, which
// outranks an undeclared one — blaming a correctly spelled slug when the
// deployment simply federates nothing would send an operator the wrong way.
func (s *Service) check(slugs []string, source string) error {
	if len(slugs) == 0 {
		return ErrNotInstrumented
	}
	if strings.TrimSpace(source) == "" {
		return ErrSourceRequired
	}
	if !slices.Contains(slugs, source) {
		return ErrUnknownSource
	}
	return nil
}

// unwrap returns the product's `data` when it enveloped its answer, and the
// whole body otherwise — the single-job writes are documented bare, the bulk
// one as `{results}`.
func unwrap(raw []byte) (json.RawMessage, error) {
	var env struct {
		Data json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		return nil, fmt.Errorf("delivery: unreadable write response: %w", err)
	}
	if env.Data != nil {
		return env.Data, nil
	}
	return raw, nil
}

// ValidID reports whether id may be sent to the product as a job id.
func ValidID(id string) bool { return idPattern.MatchString(id) }
