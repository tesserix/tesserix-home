package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/repository"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/service"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/storage"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/auth"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/productscope"
	"github.com/tesserix/tesserix-home/platform-api/internal/platform/testdb"
)

const (
	project = "386377618200461939"
	console = "386382971877196703"
	devBot  = "dev-machine"
	prodBot = "prod-machine"
	agentA  = "agent-alice"
	agentB  = "agent-bob"
)

type parser struct{ claims atomic.Pointer[auth.Claims] }

func (p *parser) Parse(context.Context, string) (*auth.Claims, error) { return p.claims.Load(), nil }

type env struct {
	t     *testing.T
	srv   http.Handler
	p     *parser
	files *storage.Fake
}

func newEnv(t *testing.T) *env { return build(t, storage.NewFake()) }

func newEnvWithoutStore(t *testing.T) *env { return build(t, nil) }

func build(t *testing.T, files *storage.Fake) *env {
	t.Helper()
	p := &parser{}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	svc := service.New(repository.New(testdb.New(t), repository.DefaultLimits()), service.Options{PollEvery: 20 * time.Millisecond, Store: store(files)})
	scope := productscope.NewRegistry(map[string]string{devBot: "mark8ly", prodBot: "mark8ly"})
	mux := http.NewServeMux()
	New(svc, log, scope, []string{devBot}).Routes(mux, auth.NewVerifier(p, project))
	return &env{t: t, srv: mux, p: p, files: files}
}

func (e *env) as(subject string, roles ...string) {
	e.p.claims.Store(&auth.Claims{Subject: subject, ClientID: console, Audience: []string{project},
		Issuer: "https://auth.tesserix.app", ExpiresAt: time.Now().Add(time.Hour), Roles: roles})
}

func (e *env) do(method, path string, body any) (int, map[string]any) {
	e.t.Helper()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req := httptest.NewRequest(method, path, rd)
	req.Header.Set("Authorization", "Bearer a.b.c")
	rec := httptest.NewRecorder()
	e.srv.ServeHTTP(rec, req)
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

func data(m map[string]any) map[string]any { d, _ := m["data"].(map[string]any); return d }
func errCode(m map[string]any) string {
	er, _ := m["error"].(map[string]any)
	c, _ := er["code"].(string)
	return c
}

const q = "?tenant_id=t1&requester_id=u1"

func TestFullConversationThroughTheHTTPSurface(t *testing.T) {
	e := newEnv(t)

	e.as(devBot, "product-chat")
	st, out := e.do("POST", "/v1/customer-chats"+q, map[string]any{
		"tenant_name": "Acme Foods", "store_name": "Acme Online", "requester_name": "Pat Owner",
		"requester_email": "pat@acme.test", "body": "My payouts look wrong", "client_id": "c1"})
	if st != 201 {
		t.Fatalf("start = %d %v", st, out)
	}
	chat := data(out)["chat"].(map[string]any)
	id := chat["id"].(string)
	if chat["status"] != "queued" || chat["environment"] != "development" || chat["tenant_name"] != "Acme Foods" {
		t.Fatalf("chat = %v", chat)
	}

	e.as(agentA, "support", "respond", "platform")
	st, out = e.do("GET", "/v1/chats?environment=development&status=queued", nil)
	list := data(out)["chats"].([]any)
	if st != 200 || len(list) != 1 || list[0].(map[string]any)["store_name"] != "Acme Online" {
		t.Fatalf("queue = %d %v", st, out)
	}
	if st, out = e.do("GET", "/v1/chats?environment=production&status=queued", nil); len(data(out)["chats"].([]any)) != 0 {
		t.Fatalf("the production queue shows a development chat: %d %v", st, out)
	}

	if st, out = e.do("POST", "/v1/chats/"+id+"/messages", map[string]any{"body": "too early", "agent_name": "Alice"}); st != 422 {
		t.Fatalf("replying before accepting = %d %v, want 422", st, out)
	}
	if st, out = e.do("POST", "/v1/chats/"+id+"/accept", map[string]any{"agent_name": "Alice"}); st != 200 {
		t.Fatalf("accept = %d %v", st, out)
	}
	if got := data(out)["chat"].(map[string]any)["assignee_id"]; got != agentA {
		t.Fatalf("assignee_id = %v, want the caller's own subject", got)
	}

	e.as(agentB, "support", "respond", "platform")
	if st, out = e.do("POST", "/v1/chats/"+id+"/accept", map[string]any{"agent_name": "Bob"}); st != 409 || errCode(out) != "CHAT_NOT_QUEUED" {
		t.Fatalf("second accept = %d %v", st, out)
	}

	e.as(agentA, "support", "respond", "platform")
	if st, _ = e.do("POST", "/v1/chats/"+id+"/messages", map[string]any{"body": "Hi Pat, looking now", "agent_name": "Alice", "client_id": "a1"}); st != 201 {
		t.Fatalf("agent send = %d", st)
	}
	e.do("POST", "/v1/chats/"+id+"/typing", map[string]any{"typing": true, "agent_name": "Alice"})

	e.as(devBot, "product-chat")
	st, out = e.do("GET", "/v1/customer-chats/"+id+q, nil)
	msgs := data(out)["messages"].([]any)
	if st != 200 || len(msgs) != 2 || msgs[1].(map[string]any)["author_name"] != "Alice" {
		t.Fatalf("customer thread = %d %v", st, out)
	}
	st, out = e.do("GET", "/v1/customer-chats/"+id+"/events"+q+"&after=0&wait=0", nil)
	types := map[string]bool{}
	for _, ev := range data(out)["events"].([]any) {
		types[ev.(map[string]any)["type"].(string)] = true
	}
	if st != 200 || !types["chat.accepted"] || !types["typing"] || !types["message.created"] {
		t.Fatalf("customer events = %v", types)
	}
	if st, _ = e.do("POST", "/v1/customer-chats/"+id+"/messages"+q, map[string]any{"body": "Thanks!", "client_id": "c2"}); st != 201 {
		t.Fatalf("customer send = %d", st)
	}

	e.as(agentA, "support", "respond", "platform")
	if st, out = e.do("POST", "/v1/chats/"+id+"/close", map[string]any{"agent_name": "Alice"}); st != 200 || data(out)["chat"].(map[string]any)["close_reason"] != "resolved" {
		t.Fatalf("close = %d %v", st, out)
	}
	if st, out = e.do("POST", "/v1/chats/"+id+"/messages", map[string]any{"body": "x", "agent_name": "Alice"}); st != 409 || errCode(out) != "CHAT_CLOSED" {
		t.Fatalf("send after close = %d %v", st, out)
	}
}

func TestCapabilityGates(t *testing.T) {
	e := newEnv(t)
	e.as(devBot, "product-chat")
	_, out := e.do("POST", "/v1/customer-chats"+q, map[string]any{"tenant_name": "A", "requester_name": "P", "body": "hi"})
	id := data(out)["chat"].(map[string]any)["id"].(string)

	if st, _ := e.do("GET", "/v1/chats?environment=development", nil); st != 403 {
		t.Errorf("a product machine reached the operator queue: %d", st)
	}
	if st, _ := e.do("POST", "/v1/chats/"+id+"/accept", map[string]any{"agent_name": "x"}); st != 403 {
		t.Errorf("a product machine accepted a chat: %d", st)
	}

	e.as(agentA, "support", "platform")
	if st, _ := e.do("GET", "/v1/chats?environment=development", nil); st != 200 {
		t.Errorf("support cannot read the queue: %d", st)
	}
	if st, _ := e.do("POST", "/v1/chats/"+id+"/accept", map[string]any{"agent_name": "x"}); st != 403 {
		t.Errorf("support without respond accepted a chat: %d", st)
	}
	if st, _ := e.do("GET", "/v1/customer-chats/current"+q, nil); st != 403 {
		t.Errorf("an operator reached the customer surface: %d", st)
	}
}

func TestAnUnmappedMachineIsRefusedAndEnvironmentIsServerDerived(t *testing.T) {
	e := newEnv(t)
	e.as("stranger", "product-chat")
	if st, _ := e.do("GET", "/v1/customer-chats/current"+q, nil); st != 403 {
		t.Fatalf("an unmapped machine = %d, want 403", st)
	}

	e.as(prodBot, "product-chat")
	_, out := e.do("POST", "/v1/customer-chats"+q, map[string]any{"tenant_name": "A", "requester_name": "P", "body": "hi", "environment": "development"})
	if out["success"] == true {
		t.Fatal("an environment field in the body must be rejected, the server derives it")
	}
	_, out = e.do("POST", "/v1/customer-chats"+q, map[string]any{"tenant_name": "A", "requester_name": "P", "body": "hi"})
	if got := data(out)["chat"].(map[string]any)["environment"]; got != "production" {
		t.Fatalf("environment = %v, want production for the production machine", got)
	}
}

func TestAcceptNextTakesTheOldestWaitingChat(t *testing.T) {
	e := newEnv(t)
	e.as(devBot, "product-chat")
	e.do("POST", "/v1/customer-chats?tenant_id=t1&requester_id=u1", map[string]any{"tenant_name": "First", "requester_name": "P", "body": "1"})
	e.do("POST", "/v1/customer-chats?tenant_id=t2&requester_id=u2", map[string]any{"tenant_name": "Second", "requester_name": "P", "body": "2"})
	e.as(agentA, "support", "respond", "platform")
	st, out := e.do("POST", "/v1/chats/accept-next", map[string]any{"environment": "development", "agent_name": "Alice"})
	if st != 200 || data(out)["chat"].(map[string]any)["tenant_name"] != "First" {
		t.Fatalf("accept-next = %d %v", st, out)
	}
	e.do("POST", "/v1/chats/accept-next", map[string]any{"environment": "development", "agent_name": "Alice"})
	if st, out = e.do("POST", "/v1/chats/accept-next", map[string]any{"environment": "development", "agent_name": "Alice"}); st != 409 || errCode(out) != "QUEUE_EMPTY" {
		t.Fatalf("empty queue = %d %v", st, out)
	}
}

func TestDevelopmentChatsNeedPlatformAccessOnEveryRoute(t *testing.T) {
	e := newEnv(t)
	e.as(devBot, "product-chat")
	_, out := e.do("POST", "/v1/customer-chats"+q, map[string]any{"tenant_name": "Dev", "requester_name": "P", "body": "hi"})
	id := data(out)["chat"].(map[string]any)["id"].(string)
	e.as(prodBot, "product-chat")
	_, out = e.do("POST", "/v1/customer-chats"+q, map[string]any{"tenant_name": "Live", "requester_name": "P", "body": "hi"})
	liveID := data(out)["chat"].(map[string]any)["id"].(string)

	e.as(agentA, "support", "respond") // no platform surface
	for name, call := range map[string]func() int{
		"list": func() int { st, _ := e.do("GET", "/v1/chats?environment=development", nil); return st },
		"events": func() int {
			st, _ := e.do("GET", "/v1/chats/events?environment=development&after=0&wait=0", nil)
			return st
		},
		"thread": func() int { st, _ := e.do("GET", "/v1/chats/"+id, nil); return st },
		"accept": func() int {
			st, _ := e.do("POST", "/v1/chats/"+id+"/accept", map[string]any{"agent_name": "A"})
			return st
		},
		"accept-next": func() int {
			st, _ := e.do("POST", "/v1/chats/accept-next", map[string]any{"environment": "development", "agent_name": "A"})
			return st
		},
		"message": func() int {
			st, _ := e.do("POST", "/v1/chats/"+id+"/messages", map[string]any{"body": "x", "agent_name": "A"})
			return st
		},
	} {
		if st := call(); st != 403 {
			t.Errorf("%s on a development chat without platform = %d, want 403", name, st)
		}
	}
	if st, _ := e.do("GET", "/v1/chats/"+liveID, nil); st != 200 {
		t.Errorf("a production chat must stay readable with support alone, got %d", st)
	}
	if st, _ := e.do("POST", "/v1/chats/"+liveID+"/accept", map[string]any{"agent_name": "A"}); st != 200 {
		t.Errorf("a production chat must be acceptable with support+respond, got %d", st)
	}
}

// store avoids the typed-nil interface trap: a nil *Fake must mean "no store".
func store(f *storage.Fake) storage.Store {
	if f == nil {
		return nil
	}
	return f
}

func TestOperatorStreamTakesTheAgentNameFromAHeaderNotTheURL(t *testing.T) {
	e := newEnv(t)
	e.as(agentA, "support", "respond")
	req := httptest.NewRequest("GET", "/v1/chats/events?environment=production&after=0&wait=0", nil)
	req.Header.Set("Authorization", "Bearer a.b.c")
	req.Header.Set("X-Agent-Name", "Alice")
	rec := httptest.NewRecorder()
	e.srv.ServeHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatalf("stream with header name = %d %s", rec.Code, rec.Body.String())
	}
}
