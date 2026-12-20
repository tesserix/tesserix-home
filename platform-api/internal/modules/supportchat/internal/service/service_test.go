package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/domain"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/repository"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/service"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/testdb"
)

func newSvc(t *testing.T) *service.Service {
	t.Helper()
	return service.New(repository.New(testdb.New(t), repository.DefaultLimits()), service.Options{PollEvery: 20 * time.Millisecond})
}

func caller(tenant, user string) service.Caller {
	return service.Caller{Product: "mark8ly", Environment: domain.EnvDevelopment, TenantID: tenant,
		Customer: service.Customer{ID: user, Name: "Pat " + user, Email: user + "@example.com"}}
}

func start(t *testing.T, s *service.Service, c service.Caller, body string) domain.Chat {
	t.Helper()
	chat, _, err := s.Start(context.Background(), c, service.StartInput{TenantName: "Acme", StoreName: "Acme Store", Body: body, ClientID: "first"})
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	return chat
}

func TestAChatIsInvisibleToEveryoneButItsRequester(t *testing.T) {
	s := newSvc(t)
	ctx := context.Background()
	chat := start(t, s, caller("t1", "u1"), "help")

	for name, c := range map[string]service.Caller{
		"other user same tenant": caller("t1", "u2"),
		"same user other tenant": caller("t2", "u1"),
		"other environment":      {Product: "mark8ly", Environment: domain.EnvProduction, TenantID: "t1", Customer: service.Customer{ID: "u1", Name: "x"}},
		"other product":          {Product: "fe3dr", Environment: domain.EnvDevelopment, TenantID: "t1", Customer: service.Customer{ID: "u1", Name: "x"}},
	} {
		if _, err := s.CustomerThread(ctx, c, chat.ID, 0); !errors.Is(err, service.ErrNotFound) {
			t.Errorf("%s: read err = %v, want not found", name, err)
		}
		if _, err := s.CustomerSend(ctx, c, chat.ID, "hi", ""); !errors.Is(err, service.ErrNotFound) {
			t.Errorf("%s: send err = %v, want not found", name, err)
		}
	}
}

func TestMessagesAreValidated(t *testing.T) {
	s := newSvc(t)
	ctx := context.Background()
	c := caller("t1", "u1")
	if _, _, err := s.Start(ctx, c, service.StartInput{TenantName: "A", Body: "   "}); !errors.Is(err, service.ErrRefused) {
		t.Fatalf("blank body: %v", err)
	}
	if _, _, err := s.Start(ctx, c, service.StartInput{TenantName: "A", Body: strings.Repeat("x", domain.MaxBody+1)}); !errors.Is(err, service.ErrRefused) {
		t.Fatalf("oversized body: %v", err)
	}
	if _, _, err := s.Start(ctx, c, service.StartInput{Body: "hi"}); !errors.Is(err, service.ErrRefused) {
		t.Fatalf("missing tenant name: %v", err)
	}
	if _, _, err := s.Start(ctx, service.Caller{}, service.StartInput{TenantName: "A", Body: "hi"}); !errors.Is(err, service.ErrRefused) {
		t.Fatalf("unscoped caller: %v", err)
	}
}

func TestStartingAgainResumesTheOpenChat(t *testing.T) {
	s := newSvc(t)
	c := caller("t1", "u1")
	a := start(t, s, c, "one")
	b, msg, err := s.Start(context.Background(), c, service.StartInput{TenantName: "Acme", Body: "two", ClientID: "second"})
	if err != nil || b.ID != a.ID || msg.Body != "two" {
		t.Fatalf("second start: chat %s (want %s), err %v", b.ID, a.ID, err)
	}
	cur, _ := s.Current(context.Background(), c)
	if cur == nil || cur.ID != a.ID {
		t.Fatal("Current must return the open chat")
	}
}

func TestAnAgentMustHoldAChatToSpeakInIt(t *testing.T) {
	s := newSvc(t)
	ctx := context.Background()
	chat := start(t, s, caller("t1", "u1"), "help")
	alice, bob := repository.Agent{ID: "a", Name: "Alice"}, repository.Agent{ID: "b", Name: "Bob"}

	if _, err := s.AgentSend(ctx, chat.ID, "hi", "", alice); !errors.Is(err, service.ErrRefused) {
		t.Fatalf("replying before accepting: %v", err)
	}
	if _, err := s.Accept(ctx, chat.ID, alice); err != nil {
		t.Fatal(err)
	}
	if _, err := s.AgentSend(ctx, chat.ID, "hi", "", bob); !errors.Is(err, service.ErrRefused) {
		t.Fatalf("a different agent replied: %v", err)
	}
	m, err := s.AgentSend(ctx, chat.ID, "Hello, how can I help?", "m1", alice)
	if err != nil || m.AuthorName != "Alice" || m.AuthorType != domain.AuthorAgent {
		t.Fatalf("agent send = %+v, %v", m, err)
	}
}

func TestTheStreamWakesOnANewEventAndTimesOutEmptyOtherwise(t *testing.T) {
	s := newSvc(t)
	ctx := context.Background()
	c := caller("t1", "u1")
	chat := start(t, s, c, "help")

	head, err := s.CustomerWatch(ctx, c, chat.ID, -1, time.Second)
	if err != nil || head.Cursor == 0 {
		t.Fatalf("head = %+v, %v", head, err)
	}

	begin := time.Now()
	idle, err := s.CustomerWatch(ctx, c, chat.ID, head.Cursor, 150*time.Millisecond)
	if err != nil || len(idle.Events) != 0 || time.Since(begin) < 140*time.Millisecond {
		t.Fatalf("idle watch returned %d events after %v, err %v", len(idle.Events), time.Since(begin), err)
	}
	if idle.Chat == nil || idle.Chat.QueuePosition != 1 {
		t.Fatalf("the watch must carry the live queue position, got %+v", idle.Chat)
	}

	go func() {
		time.Sleep(80 * time.Millisecond)
		_, _ = s.Accept(ctx, chat.ID, repository.Agent{ID: "a", Name: "Alice"})
	}()
	begin = time.Now()
	got, err := s.CustomerWatch(ctx, c, chat.ID, head.Cursor, 5*time.Second)
	if err != nil || len(got.Events) == 0 || got.Events[0].Type != domain.EventChatAccepted {
		t.Fatalf("watch = %+v, %v; want the accept event", got.Events, err)
	}
	if time.Since(begin) > 2*time.Second {
		t.Fatalf("woke after %v, long-poll is not waking promptly", time.Since(begin))
	}
}

func TestTheOperatorListCarriesACursorToStreamFrom(t *testing.T) {
	s := newSvc(t)
	ctx := context.Background()
	start(t, s, caller("t1", "u1"), "help")
	res, err := s.List(ctx, service.ListInput{Environment: domain.EnvDevelopment, Statuses: []domain.Status{domain.StatusQueued}})
	if err != nil || len(res.Chats) != 1 || res.Cursor == 0 {
		t.Fatalf("list = %+v, %v", res, err)
	}
	start(t, s, caller("t2", "u2"), "me too")
	b, _ := s.OperatorWatch(ctx, domain.EnvDevelopment, "", res.Cursor, 100*time.Millisecond, repository.Agent{})
	if len(b.Events) == 0 || b.Events[0].Type != domain.EventChatCreated {
		t.Fatalf("operator stream after the list cursor = %+v", b.Events)
	}
	if _, err := s.List(ctx, service.ListInput{}); !errors.Is(err, service.ErrRefused) {
		t.Fatalf("list without environment: %v", err)
	}
}

func TestMerchantsNeverReceiveAnOperatorsSubject(t *testing.T) {
	s := newSvc(t)
	ctx := context.Background()
	c := caller("t1", "u1")
	chat := start(t, s, c, "help")
	agent := repository.Agent{ID: "operator-subject-123", Name: "Alice"}
	_, _ = s.Accept(ctx, chat.ID, agent)
	_, _ = s.AgentSend(ctx, chat.ID, "hello", "m1", agent)

	th, _ := s.CustomerThread(ctx, c, chat.ID, 0)
	b, _ := s.CustomerWatch(ctx, c, chat.ID, 0, 0)
	raw, _ := json.Marshal(map[string]any{"thread": th, "batch": b})
	if strings.Contains(string(raw), "operator-subject-123") {
		t.Fatalf("an operator subject reached the customer surface: %s", raw)
	}
	if th.Chat.AssigneeName != "Alice" {
		t.Fatal("the agent's display name must still be shown to the merchant")
	}
	op, _ := s.OperatorThread(ctx, chat.ID, 0)
	if op.Chat.AssigneeID != "operator-subject-123" {
		t.Fatal("operators still need the assignee id")
	}
}
