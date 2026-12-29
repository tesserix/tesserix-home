// Package service calls a product's /admin/onboarding-requests surface on behalf of an operator.
package service

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"github.com/tesserix/tesserix-home/platform-api/internal/platform/federation"
)

const endpoint = "onboarding-requests"

var (
	ErrNotInstrumented = errors.New("onboardingrequests: no products serve onboarding requests")
	ErrSourceRequired  = errors.New("onboardingrequests: source is required")
	ErrUnknownSource   = errors.New("onboardingrequests: unknown source")
	ErrUnreadable      = errors.New("onboardingrequests: unreadable product response")
)

type Service struct {
	fed   *federation.Client
	slugs []string
}

func New(fed *federation.Client, slugs []string) *Service { return &Service{fed: fed, slugs: slugs} }

func (s *Service) check(source string) error {
	switch {
	case len(s.slugs) == 0:
		return ErrNotInstrumented
	case strings.TrimSpace(source) == "":
		return ErrSourceRequired
	case !slices.Contains(s.slugs, source):
		return ErrUnknownSource
	}
	return nil
}

// List is one page of the queue; Pagination is passed through untouched.
type List struct {
	Rows       json.RawMessage `json:"rows"`
	Pagination json.RawMessage `json:"pagination"`
}

func (s *Service) List(ctx context.Context, op federation.Operator, source, status, page string) (List, error) {
	if err := s.check(source); err != nil {
		return List{}, err
	}
	q := url.Values{}
	if status != "" {
		q.Set("status", status)
	}
	if page != "" {
		q.Set("page", page)
	}
	p := "/admin/onboarding-requests"
	if len(q) > 0 {
		p += "?" + q.Encode()
	}
	raw, err := s.fed.GetForEndpoint(ctx, source, endpoint, p, op)
	if err != nil {
		return List{}, err
	}
	var env struct {
		Data       json.RawMessage `json:"data"`
		Pagination json.RawMessage `json:"pagination"`
	}
	if json.Unmarshal(raw, &env) != nil || env.Data == nil {
		return List{}, ErrUnreadable
	}
	return List{Rows: env.Data, Pagination: env.Pagination}, nil
}

func (s *Service) data(raw []byte, err error) (json.RawMessage, error) {
	if err != nil {
		return nil, err
	}
	var env struct {
		Data json.RawMessage `json:"data"`
	}
	if json.Unmarshal(raw, &env) != nil || env.Data == nil {
		return nil, ErrUnreadable
	}
	return env.Data, nil
}

func (s *Service) Detail(ctx context.Context, op federation.Operator, source, id string) (json.RawMessage, error) {
	if err := s.check(source); err != nil {
		return nil, err
	}
	return s.data(s.fed.GetForEndpoint(ctx, source, endpoint, "/admin/onboarding-requests/"+id, op))
}

// AIUsage is the product's AI setup spend; days is passed through when set.
func (s *Service) AIUsage(ctx context.Context, op federation.Operator, source, days string) (json.RawMessage, error) {
	if err := s.check(source); err != nil {
		return nil, err
	}
	p := "/admin/onboarding-requests/ai-usage"
	if days != "" {
		p += "?" + url.Values{"days": {days}}.Encode()
	}
	return s.data(s.fed.GetForEndpoint(ctx, source, endpoint, p, op))
}

// Download returns a short-lived link for one file.
func (s *Service) Download(ctx context.Context, op federation.Operator, source, id, fileID string) (json.RawMessage, error) {
	if err := s.check(source); err != nil {
		return nil, err
	}
	return s.data(s.fed.GetForEndpoint(ctx, source, endpoint,
		"/admin/onboarding-requests/"+id+"/files/"+fileID+"/download", op))
}

func (s *Service) SetStatus(ctx context.Context, op federation.Operator, source, id string, body []byte, key string) (json.RawMessage, error) {
	if err := s.check(source); err != nil {
		return nil, err
	}
	return s.data(s.fed.PostForEndpoint(ctx, source, endpoint, "/admin/onboarding-requests/"+id+"/status",
		body, op, federation.PostOptions{IdempotencyKey: key}))
}

// GrantAIRuns gives the request's store more AI setup runs.
func (s *Service) GrantAIRuns(ctx context.Context, op federation.Operator, source, id string, body []byte, key string) (json.RawMessage, error) {
	if err := s.check(source); err != nil {
		return nil, err
	}
	return s.data(s.fed.PostForEndpoint(ctx, source, endpoint, "/admin/onboarding-requests/"+id+"/ai-runs",
		body, op, federation.PostOptions{IdempotencyKey: key}))
}

// ProductStatus maps a federated failure to the status an operator should see.
func ProductStatus(err error) (int, bool) {
	st, ok := federation.StatusOf(err)
	if !ok {
		return 0, false
	}
	switch st {
	case http.StatusNotFound, http.StatusConflict, http.StatusForbidden, http.StatusUnprocessableEntity, http.StatusBadRequest:
		return st, true
	}
	return 0, false
}
