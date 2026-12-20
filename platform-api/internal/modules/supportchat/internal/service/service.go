// Package service holds the support chat rules: who may touch which chat, input limits and the long-poll.
package service

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/domain"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/repository"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/storage"
)

var (
	// ErrRefused is a request the caller may not make or that is malformed; the message is safe to show.
	ErrRefused  = errors.New("refused")
	ErrNotFound = repository.ErrNotFound
)

func refuse(format string, a ...any) error {
	return fmt.Errorf("%w: %s", ErrRefused, fmt.Sprintf(format, a...))
}

// Repo is what the service needs from storage.
type Repo interface {
	Open(ctx context.Context, in repository.NewChat, now time.Time) (domain.Chat, bool, error)
	Get(ctx context.Context, id string) (domain.Chat, error)
	List(ctx context.Context, f repository.Filter, limit int) ([]domain.Chat, error)
	Messages(ctx context.Context, chatID string, afterID int64, limit int) ([]domain.Message, error)
	Post(ctx context.Context, chatID string, msg domain.Message, now time.Time) (domain.Message, domain.Chat, bool, error)
	Accept(ctx context.Context, chatID string, a repository.Agent, now time.Time) (domain.Chat, error)
	AcceptNext(ctx context.Context, env domain.Environment, product string, a repository.Agent, now time.Time) (domain.Chat, error)
	Release(ctx context.Context, chatID string, a repository.Agent, now time.Time) (domain.Chat, error)
	CloseByAgent(ctx context.Context, chatID string, a repository.Agent, now time.Time) (domain.Chat, error)
	CloseByCustomer(ctx context.Context, chatID string, now time.Time) (domain.Chat, error)
	Touch(ctx context.Context, chatID string, party domain.AuthorType, now time.Time) error
	Typing(ctx context.Context, chatID string, party domain.AuthorType, name string, on bool, now time.Time) error
	Head(ctx context.Context) (int64, error)
	Events(ctx context.Context, f repository.Filter, after int64, limit int) ([]domain.Event, error)
	Sweep(ctx context.Context, now time.Time) (repository.SweepResult, error)
	NewAttachment(ctx context.Context, a domain.Attachment, now time.Time) (domain.Attachment, error)
	Attachment(ctx context.Context, chatID, id string) (domain.Attachment, error)
	MoveAttachment(ctx context.Context, id string, from, to domain.AttachmentStatus, version string, now time.Time) (bool, error)
}

type Service struct {
	repo       Repo
	store      storage.Store
	now        func() time.Time
	pollEvery  time.Duration
	sweepEvery time.Duration
	mu         sync.Mutex
	lastSweep  time.Time
}

// Options tune timing; zero values take production defaults.
type Options struct {
	Now        func() time.Time
	PollEvery  time.Duration
	SweepEvery time.Duration
	// Store enables attachments; nil answers every attachment route as not configured.
	Store storage.Store
}

func New(repo Repo, o Options) *Service {
	if o.Now == nil {
		o.Now = time.Now
	}
	if o.PollEvery <= 0 {
		o.PollEvery = 700 * time.Millisecond
	}
	if o.SweepEvery <= 0 {
		o.SweepEvery = 30 * time.Second
	}
	return &Service{repo: repo, store: o.Store, now: o.Now, pollEvery: o.PollEvery, sweepEvery: o.SweepEvery}
}

// Customer is the merchant-side identity a product relays; the product vouches for it.
type Customer struct{ ID, Name, Email string }

// Caller is a product's machine acting for one merchant user. All chats it touches must match this scope.
type Caller struct {
	Product     string
	Environment domain.Environment
	TenantID    string
	Customer    Customer
}

func (c Caller) validate() error {
	if c.Product == "" || !c.Environment.Valid() {
		return refuse("this caller is not configured for a product environment")
	}
	if strings.TrimSpace(c.TenantID) == "" {
		return refuse("tenant_id is required")
	}
	if strings.TrimSpace(c.Customer.ID) == "" {
		return refuse("requester id is required")
	}
	return nil
}

func (c Caller) filter() repository.Filter {
	return repository.Filter{Environment: c.Environment, Product: c.Product, TenantID: c.TenantID, RequesterID: c.Customer.ID}
}

// owned loads a chat and treats anything outside the caller's scope as not found, never as forbidden.
func (s *Service) owned(ctx context.Context, c Caller, id string) (domain.Chat, error) {
	if err := c.validate(); err != nil {
		return domain.Chat{}, err
	}
	chat, err := s.repo.Get(ctx, id)
	if err != nil {
		return chat, err
	}
	if chat.Product != c.Product || chat.Environment != c.Environment || chat.TenantID != c.TenantID || chat.RequesterID != c.Customer.ID {
		return domain.Chat{}, ErrNotFound
	}
	return chat, nil
}

func cleanBody(body string, attachments int) (string, error) {
	body = strings.TrimSpace(body)
	if body == "" && attachments == 0 {
		return "", refuse("a message cannot be empty")
	}
	if utf8.RuneCountInString(body) > domain.MaxBody {
		return "", refuse("a message is limited to %d characters", domain.MaxBody)
	}
	return body, nil
}

func cleanClientID(id string) (string, error) {
	id = strings.TrimSpace(id)
	if len(id) > 100 {
		return "", refuse("client_id is limited to 100 characters")
	}
	return id, nil
}

func bound(field, v string, max int, required bool) (string, error) {
	v = strings.TrimSpace(v)
	if required && v == "" {
		return "", refuse("%s is required", field)
	}
	if utf8.RuneCountInString(v) > max {
		return "", refuse("%s is limited to %d characters", field, max)
	}
	return v, nil
}

// StartInput opens a chat with its first message.
type StartInput struct {
	TenantName string
	StoreName  string
	Body       string
	ClientID   string
}

// Start opens the requester's chat, or appends to the one they already have open.
func (s *Service) Start(ctx context.Context, c Caller, in StartInput) (domain.Chat, domain.Message, error) {
	if err := c.validate(); err != nil {
		return domain.Chat{}, domain.Message{}, err
	}
	body, err := cleanBody(in.Body, 0)
	if err != nil {
		return domain.Chat{}, domain.Message{}, err
	}
	cid, err := cleanClientID(in.ClientID)
	if err != nil {
		return domain.Chat{}, domain.Message{}, err
	}
	var nc repository.NewChat
	nc.Product, nc.Environment, nc.TenantID = c.Product, c.Environment, c.TenantID
	nc.RequesterID = c.Customer.ID
	for _, f := range []struct {
		dst     *string
		name, v string
		max     int
		req     bool
	}{
		{&nc.TenantName, "tenant_name", in.TenantName, 200, true},
		{&nc.StoreName, "store_name", in.StoreName, 200, false},
		{&nc.RequesterName, "requester name", c.Customer.Name, 200, true},
		{&nc.RequesterEmail, "requester email", c.Customer.Email, 300, false},
	} {
		if *f.dst, err = bound(f.name, f.v, f.max, f.req); err != nil {
			return domain.Chat{}, domain.Message{}, err
		}
	}
	now := s.now()
	chat, _, err := s.repo.Open(ctx, nc, now)
	if err != nil {
		return chat, domain.Message{}, err
	}
	msg, chat, _, err := s.repo.Post(ctx, chat.ID, domain.Message{
		AuthorType: domain.AuthorCustomer, AuthorID: c.Customer.ID, AuthorName: nc.RequesterName, Body: body, ClientID: cid}, now)
	if err != nil {
		return chat, msg, err
	}
	chat, err = s.repo.Get(ctx, chat.ID)
	return customerChat(chat), customerMessage(msg), err
}

// Current is the requester's open chat, else their most recent closed one, else nil.
func (s *Service) Current(ctx context.Context, c Caller) (*domain.Chat, error) {
	if err := c.validate(); err != nil {
		return nil, err
	}
	s.maybeSweep(ctx)
	chats, err := s.repo.List(ctx, c.filter(), 50)
	if err != nil || len(chats) == 0 {
		return nil, err
	}
	for i := range chats {
		if chats[i].Status != domain.StatusClosed {
			c := customerChat(chats[i])
			return &c, nil
		}
	}
	latest := chats[0]
	for _, ch := range chats[1:] {
		if ch.CreatedAt.After(latest.CreatedAt) {
			latest = ch
		}
	}
	latest = customerChat(latest)
	return &latest, nil
}

// Thread is a chat with its messages.
type Thread struct {
	Chat     domain.Chat      `json:"chat"`
	Messages []domain.Message `json:"messages"`
}

func (s *Service) thread(ctx context.Context, chat domain.Chat, after int64) (Thread, error) {
	msgs, err := s.repo.Messages(ctx, chat.ID, after, 500)
	return Thread{Chat: chat, Messages: msgs}, err
}

func (s *Service) CustomerThread(ctx context.Context, c Caller, id string, after int64) (Thread, error) {
	chat, err := s.owned(ctx, c, id)
	if err != nil {
		return Thread{}, err
	}
	t, err := s.thread(ctx, chat, after)
	t.Chat, t.Messages = customerChat(t.Chat), customerMessages(t.Messages)
	return t, err
}

func (s *Service) CustomerSend(ctx context.Context, c Caller, id, body, clientID string, attachmentIDs ...string) (domain.Message, error) {
	chat, err := s.owned(ctx, c, id)
	if err != nil {
		return domain.Message{}, err
	}
	body, err = cleanBody(body, len(attachmentIDs))
	if err != nil {
		return domain.Message{}, err
	}
	cid, err := cleanClientID(clientID)
	if err != nil {
		return domain.Message{}, err
	}
	m, _, _, err := s.repo.Post(ctx, chat.ID, domain.Message{
		AuthorType: domain.AuthorCustomer, AuthorID: c.Customer.ID, AuthorName: chat.RequesterName, Body: body, ClientID: cid, AttachmentIDs: attachmentIDs}, s.now())
	return customerMessage(m), err
}

func (s *Service) CustomerTyping(ctx context.Context, c Caller, id string, on bool) error {
	chat, err := s.owned(ctx, c, id)
	if err != nil {
		return err
	}
	return s.repo.Typing(ctx, chat.ID, domain.AuthorCustomer, chat.RequesterName, on, s.now())
}

func (s *Service) CustomerClose(ctx context.Context, c Caller, id string) (domain.Chat, error) {
	chat, err := s.owned(ctx, c, id)
	if err != nil {
		return chat, err
	}
	closed, err := s.repo.CloseByCustomer(ctx, chat.ID, s.now())
	return customerChat(closed), err
}

// ---- operator side ----

// ListInput filters the console queue.
type ListInput struct {
	Environment domain.Environment
	Product     string
	TenantID    string
	Statuses    []domain.Status
	AssigneeID  string
	Limit       int
}

// ListResult carries the cursor to stream from, read before the list so no event is missed.
type ListResult struct {
	Chats  []domain.Chat `json:"chats"`
	Cursor int64         `json:"cursor"`
}

func (s *Service) List(ctx context.Context, in ListInput) (ListResult, error) {
	if !in.Environment.Valid() {
		return ListResult{}, refuse("environment must be production or development")
	}
	if in.Limit <= 0 || in.Limit > 200 {
		in.Limit = 100
	}
	s.maybeSweep(ctx)
	head, err := s.repo.Head(ctx)
	if err != nil {
		return ListResult{}, err
	}
	chats, err := s.repo.List(ctx, repository.Filter{Environment: in.Environment, Product: in.Product, TenantID: in.TenantID,
		Statuses: in.Statuses, AssigneeID: in.AssigneeID}, in.Limit)
	return ListResult{Chats: chats, Cursor: head}, err
}

// EnvironmentOf reports which environment a chat belongs to, so a route can gate on the resource itself.
func (s *Service) EnvironmentOf(ctx context.Context, id string) (domain.Environment, error) {
	chat, err := s.repo.Get(ctx, id)
	return chat.Environment, err
}

func (s *Service) OperatorThread(ctx context.Context, id string, after int64) (Thread, error) {
	chat, err := s.repo.Get(ctx, id)
	if err != nil {
		return Thread{}, err
	}
	return s.thread(ctx, chat, after)
}

func agent(a repository.Agent) (repository.Agent, error) {
	a.ID = strings.TrimSpace(a.ID)
	name, err := bound("agent name", a.Name, 120, true)
	if a.ID == "" {
		return a, refuse("agent id is required")
	}
	a.Name = name
	return a, err
}

func (s *Service) Accept(ctx context.Context, id string, a repository.Agent) (domain.Chat, error) {
	a, err := agent(a)
	if err != nil {
		return domain.Chat{}, err
	}
	return s.repo.Accept(ctx, id, a, s.now())
}

func (s *Service) AcceptNext(ctx context.Context, env domain.Environment, product string, a repository.Agent) (domain.Chat, error) {
	if !env.Valid() {
		return domain.Chat{}, refuse("environment must be production or development")
	}
	a, err := agent(a)
	if err != nil {
		return domain.Chat{}, err
	}
	s.maybeSweep(ctx)
	return s.repo.AcceptNext(ctx, env, product, a, s.now())
}

func (s *Service) Release(ctx context.Context, id string, a repository.Agent) (domain.Chat, error) {
	a, err := agent(a)
	if err != nil {
		return domain.Chat{}, err
	}
	return s.repo.Release(ctx, id, a, s.now())
}

func (s *Service) AgentClose(ctx context.Context, id string, a repository.Agent) (domain.Chat, error) {
	a, err := agent(a)
	if err != nil {
		return domain.Chat{}, err
	}
	return s.repo.CloseByAgent(ctx, id, a, s.now())
}

// AgentSend posts as the chat's assignee only; an agent cannot speak in a chat they do not hold.
func (s *Service) AgentSend(ctx context.Context, id, body, clientID string, a repository.Agent, attachmentIDs ...string) (domain.Message, error) {
	a, err := agent(a)
	if err != nil {
		return domain.Message{}, err
	}
	chat, err := s.repo.Get(ctx, id)
	if err != nil {
		return domain.Message{}, err
	}
	if chat.Status == domain.StatusClosed {
		return domain.Message{}, repository.ErrClosed
	}
	if chat.Status != domain.StatusActive || chat.AssigneeID != a.ID {
		return domain.Message{}, refuse("accept this chat before replying")
	}
	if body, err = cleanBody(body, len(attachmentIDs)); err != nil {
		return domain.Message{}, err
	}
	cid, err := cleanClientID(clientID)
	if err != nil {
		return domain.Message{}, err
	}
	m, _, _, err := s.repo.Post(ctx, id, domain.Message{AuthorType: domain.AuthorAgent, AuthorID: a.ID, AuthorName: a.Name, Body: body, ClientID: cid, AttachmentIDs: attachmentIDs}, s.now())
	return m, err
}

func (s *Service) AgentTyping(ctx context.Context, id string, a repository.Agent, on bool) error {
	a, err := agent(a)
	if err != nil {
		return err
	}
	chat, err := s.repo.Get(ctx, id)
	if err != nil {
		return err
	}
	if chat.Status == domain.StatusClosed {
		return repository.ErrClosed
	}
	if chat.Status != domain.StatusActive || chat.AssigneeID != a.ID {
		return refuse("accept this chat before replying")
	}
	return s.repo.Typing(ctx, id, domain.AuthorAgent, a.Name, on, s.now())
}

// ---- streaming ----

// Batch is one long-poll answer. Chat is the live snapshot for single-chat (customer) streams.
type Batch struct {
	Events []domain.Event `json:"events"`
	Cursor int64          `json:"cursor"`
	Chat   *domain.Chat   `json:"chat,omitempty"`
}

// maxWait bounds a held request below the Lambda and CloudFront limits.
const maxWait = 25 * time.Second

// Wait returns events after the cursor, holding the request until one arrives or wait elapses.
// touch, when set, runs once per call to mark the watcher present.
func (s *Service) Wait(ctx context.Context, f repository.Filter, after int64, wait time.Duration, touch func(context.Context) error) (Batch, error) {
	if wait > maxWait {
		wait = maxWait
	}
	if touch != nil {
		if err := touch(ctx); err != nil && !errors.Is(err, ErrNotFound) {
			return Batch{}, err
		}
	}
	if after < 0 {
		head, err := s.repo.Head(ctx)
		return Batch{Events: []domain.Event{}, Cursor: head}, err
	}
	deadline := time.Now().Add(wait)
	for {
		s.maybeSweep(ctx)
		evs, err := s.repo.Events(ctx, f, after, 200)
		if err != nil {
			return Batch{}, err
		}
		if len(evs) > 0 || !time.Now().Before(deadline) {
			b := Batch{Events: evs, Cursor: after}
			if len(evs) > 0 {
				b.Cursor = evs[len(evs)-1].Seq
			}
			if f.ChatID != "" {
				if chat, err := s.repo.Get(ctx, f.ChatID); err == nil {
					b.Chat = &chat
				}
			}
			return b, nil
		}
		select {
		case <-ctx.Done():
			return Batch{Events: []domain.Event{}, Cursor: after}, nil
		case <-time.After(s.pollEvery):
		}
	}
}

// CustomerWatch streams one chat for its requester.
func (s *Service) CustomerWatch(ctx context.Context, c Caller, id string, after int64, wait time.Duration) (Batch, error) {
	chat, err := s.owned(ctx, c, id)
	if err != nil {
		return Batch{}, err
	}
	f := repository.Filter{Environment: c.Environment, Product: c.Product, TenantID: c.TenantID, ChatID: chat.ID}
	b, err := s.Wait(ctx, f, after, wait, func(ctx context.Context) error {
		return s.repo.Touch(ctx, chat.ID, domain.AuthorCustomer, s.now())
	})
	b.Events = customerEvents(b.Events)
	if b.Chat != nil {
		c := customerChat(*b.Chat)
		b.Chat = &c
	}
	return b, err
}

// OperatorWatch streams every chat in an environment. A held chat's agent is marked present.
func (s *Service) OperatorWatch(ctx context.Context, env domain.Environment, product string, after int64, wait time.Duration, a repository.Agent) (Batch, error) {
	if !env.Valid() {
		return Batch{}, refuse("environment must be production or development")
	}
	return s.Wait(ctx, repository.Filter{Environment: env, Product: product}, after, wait, func(ctx context.Context) error {
		if a.ID == "" {
			return nil
		}
		held, err := s.repo.List(ctx, repository.Filter{Environment: env, AssigneeID: a.ID, Statuses: []domain.Status{domain.StatusActive}}, domain.MaxActivePerAgent)
		if err != nil {
			return err
		}
		for _, h := range held {
			if err := s.repo.Touch(ctx, h.ID, domain.AuthorAgent, s.now()); err != nil {
				return err
			}
		}
		return nil
	})
}

// Sweep runs the timeout and retention pass; called by the scheduler and lazily by readers.
func (s *Service) Sweep(ctx context.Context) (repository.SweepResult, error) {
	s.mu.Lock()
	s.lastSweep = s.now()
	s.mu.Unlock()
	return s.repo.Sweep(ctx, s.now())
}

func (s *Service) maybeSweep(ctx context.Context) {
	s.mu.Lock()
	due := s.now().Sub(s.lastSweep) >= s.sweepEvery
	if due {
		s.lastSweep = s.now()
	}
	s.mu.Unlock()
	if due {
		_, _ = s.repo.Sweep(ctx, s.now())
	}
}
