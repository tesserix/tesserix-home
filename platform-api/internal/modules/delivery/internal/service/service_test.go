package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/delivery/internal/service"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/federation"
)

func build(t *testing.T, outbox, emails []string) *service.Service {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		t.Error("a refused call still reached the product")
	}))
	t.Cleanup(srv.Close)
	fed := federation.NewClient(federation.NewRegistry([]federation.Product{
		{Slug: "mark8ly", Services: []federation.Service{{Name: "mark8ly", BaseURL: srv.URL, Endpoints: []string{"outbox", "email-sends"}}}}}), srv.Client())
	return service.New(fed, outbox, emails, slog.New(slog.NewTextHandler(io.Discard, nil)))
}

func op() federation.Operator {
	return federation.Operator{ID: "operator-1", Capability: "platform"}
}

// "Nothing serves this" outranks "your source is wrong": with nothing declared
// every source is unknown, and blaming a correctly spelled slug misleads.
func TestNothingDeclaredIsNotInstrumentedBeforeTheSourceIsChecked(t *testing.T) {
	s := build(t, nil, nil)
	if _, err := s.Outbox(context.Background(), op(), "", url.Values{}); !errors.Is(err, service.ErrNotInstrumented) {
		t.Errorf("outbox err = %v", err)
	}
	if _, err := s.EmailSends(context.Background(), op(), "mark8ly", url.Values{}); !errors.Is(err, service.ErrNotInstrumented) {
		t.Errorf("email err = %v", err)
	}
}

func TestASourceIsRequiredAndMustBeDeclaredForThatEndpoint(t *testing.T) {
	s := build(t, []string{"mark8ly"}, []string{"other"})
	if _, err := s.Outbox(context.Background(), op(), " ", nil); !errors.Is(err, service.ErrSourceRequired) {
		t.Errorf("blank source err = %v", err)
	}
	if _, err := s.Outbox(context.Background(), op(), "other", nil); !errors.Is(err, service.ErrUnknownSource) {
		t.Errorf("other's outbox err = %v", err)
	}
	if _, err := s.EmailSends(context.Background(), op(), "mark8ly", nil); !errors.Is(err, service.ErrUnknownSource) {
		t.Errorf("mark8ly's email-sends err = %v", err)
	}
	if _, err := s.Requeue(context.Background(), op(), "kora", "id-1", "k"); !errors.Is(err, service.ErrUnknownSource) {
		t.Errorf("requeue err = %v", err)
	}
}

func TestAnIdThatCannotBePartOfAPathIsRefusedBeforeTheCall(t *testing.T) {
	s := build(t, []string{"mark8ly"}, nil)
	for _, id := range []string{"", "a/b", "..", "a b", "a?b"} {
		if _, err := s.Requeue(context.Background(), op(), "mark8ly", id, "k"); !errors.Is(err, service.ErrMalformedID) {
			t.Errorf("id %q err = %v", id, err)
		}
	}
}
