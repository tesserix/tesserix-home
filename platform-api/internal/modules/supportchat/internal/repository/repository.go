// Package repository is the only code that touches the support chat tables.
package repository

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/domain"
)

var (
	ErrNotFound     = errors.New("chat not found")
	ErrClosed       = errors.New("chat is closed")
	ErrNotQueued    = errors.New("chat is not waiting in the queue")
	ErrNotActive    = errors.New("chat is not active")
	ErrNotAssignee  = errors.New("chat belongs to another agent")
	ErrAgentAtLimit = errors.New("agent already has the maximum number of active chats")
	ErrQueueEmpty   = errors.New("the queue is empty")
)

// Pool is what the repository needs from pgxpool.
type Pool interface {
	Begin(ctx context.Context) (pgx.Tx, error)
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

var _ Pool = (*pgxpool.Pool)(nil)

// Limits are the timing rules the snapshots and the sweep apply.
type Limits struct {
	ReplyTimeout   time.Duration
	AbandonTimeout time.Duration
	Retention      time.Duration
	EphemeralTTL   time.Duration
	MaxActive      int
}

func DefaultLimits() Limits {
	return Limits{
		ReplyTimeout:   domain.CustomerReplyTimeout,
		AbandonTimeout: domain.QueueAbandonTimeout,
		Retention:      domain.Retention,
		EphemeralTTL:   domain.EphemeralEventTTL,
		MaxActive:      domain.MaxActivePerAgent,
	}
}

type Repository struct {
	pool   Pool
	limits Limits
}

func New(pool Pool, limits Limits) *Repository { return &Repository{pool: pool, limits: limits} }

type querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

const chatColumns = `c.id::text, c.product_id, c.environment, c.tenant_id, c.tenant_name, c.store_name,
	c.requester_id, c.requester_name, c.requester_email, c.status, COALESCE(c.close_reason, ''),
	COALESCE(c.assignee_id, ''), COALESCE(c.assignee_name, ''), c.queued_at, c.accepted_at, c.closed_at,
	c.awaiting_customer_since, c.customer_seen_at, c.agent_seen_at, c.last_message_at,
	COALESCE(left((SELECT m.body FROM support_chat_messages m WHERE m.chat_id = c.id AND m.author_type <> 'system' ORDER BY m.id DESC LIMIT 1), 140), ''),
	c.created_at,
	CASE WHEN c.status = 'queued' THEN 1 + (SELECT count(*) FROM support_chats q
		WHERE q.product_id = c.product_id AND q.environment = c.environment AND q.status = 'queued'
		AND (q.queued_at, q.id) < (c.queued_at, c.id)) ELSE 0 END`

func (r *Repository) scanChat(row pgx.Row) (domain.Chat, error) {
	var c domain.Chat
	var env, status, reason string
	err := row.Scan(&c.ID, &c.Product, &env, &c.TenantID, &c.TenantName, &c.StoreName,
		&c.RequesterID, &c.RequesterName, &c.RequesterEmail, &status, &reason,
		&c.AssigneeID, &c.AssigneeName, &c.QueuedAt, &c.AcceptedAt, &c.ClosedAt,
		&c.AwaitingCustomerSince, &c.CustomerSeenAt, &c.AgentSeenAt, &c.LastMessageAt,
		&c.LastMessage, &c.CreatedAt, &c.QueuePosition)
	if errors.Is(err, pgx.ErrNoRows) {
		return c, ErrNotFound
	}
	if err != nil {
		return c, err
	}
	c.Environment, c.Status, c.CloseReason = domain.Environment(env), domain.Status(status), domain.CloseReason(reason)
	if c.Status == domain.StatusActive && c.AwaitingCustomerSince != nil {
		d := c.AwaitingCustomerSince.Add(r.limits.ReplyTimeout)
		c.ReplyDeadline = &d
	}
	return c, nil
}

func (r *Repository) loadChat(ctx context.Context, q querier, id string, lock bool) (domain.Chat, error) {
	sql := `SELECT ` + chatColumns + ` FROM support_chats c WHERE c.id = $1::uuid`
	if lock {
		sql += ` FOR UPDATE OF c`
	}
	return r.scanChat(q.QueryRow(ctx, sql, id))
}

// Get returns one chat with its live queue position.
func (r *Repository) Get(ctx context.Context, id string) (domain.Chat, error) {
	if !validUUID(id) {
		return domain.Chat{}, ErrNotFound
	}
	return r.loadChat(ctx, r.pool, id, false)
}

func (r *Repository) emit(ctx context.Context, tx pgx.Tx, now time.Time, c domain.Chat, t domain.EventType, extra map[string]any) error {
	c.QueuePosition = 0
	payload := map[string]any{"chat": c}
	for k, v := range extra {
		payload[k] = v
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("encoding event: %w", err)
	}
	_, err = tx.Exec(ctx, `INSERT INTO support_chat_events (product_id, environment, tenant_id, chat_id, type, payload, created_at)
		VALUES ($1, $2, $3, $4::uuid, $5, $6, $7)`, c.Product, string(c.Environment), c.TenantID, c.ID, string(t), raw, now)
	return err
}

func (r *Repository) inTx(ctx context.Context, fn func(tx pgx.Tx) error) error {
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// NewChat is the request to open a conversation.
type NewChat struct {
	Product        string
	Environment    domain.Environment
	TenantID       string
	TenantName     string
	StoreName      string
	RequesterID    string
	RequesterName  string
	RequesterEmail string
}

// Open starts a chat, or returns the requester's existing open one. created reports which.
func (r *Repository) Open(ctx context.Context, in NewChat, now time.Time) (chat domain.Chat, created bool, err error) {
	for attempt := 0; attempt < 2; attempt++ {
		err = r.inTx(ctx, func(tx pgx.Tx) error {
			var id string
			e := tx.QueryRow(ctx, `SELECT id::text FROM support_chats
				WHERE product_id = $1 AND environment = $2 AND tenant_id = $3 AND requester_id = $4 AND status <> 'closed'
				FOR UPDATE`, in.Product, string(in.Environment), in.TenantID, in.RequesterID).Scan(&id)
			if e == nil {
				chat, e = r.loadChat(ctx, tx, id, false)
				created = false
				return e
			}
			if !errors.Is(e, pgx.ErrNoRows) {
				return e
			}
			if e = tx.QueryRow(ctx, `INSERT INTO support_chats
				(product_id, environment, tenant_id, tenant_name, store_name, requester_id, requester_name, requester_email,
				 queued_at, customer_seen_at, last_message_at, created_at, updated_at)
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, $9, $9, $9) RETURNING id::text`,
				in.Product, string(in.Environment), in.TenantID, in.TenantName, in.StoreName,
				in.RequesterID, in.RequesterName, in.RequesterEmail, now).Scan(&id); e != nil {
				return e
			}
			if chat, e = r.loadChat(ctx, tx, id, false); e != nil {
				return e
			}
			created = true
			return r.emit(ctx, tx, now, chat, domain.EventChatCreated, nil)
		})
		var pg *pgconn.PgError
		if errors.As(err, &pg) && pg.Code == "23505" {
			continue
		}
		return chat, created, err
	}
	return chat, created, err
}

// Post appends a message. A repeated (chat, author type, client id) returns the original with duplicate=true.
func (r *Repository) Post(ctx context.Context, chatID string, msg domain.Message, now time.Time) (out domain.Message, chat domain.Chat, duplicate bool, err error) {
	if !validUUID(chatID) {
		return out, chat, false, ErrNotFound
	}
	err = r.inTx(ctx, func(tx pgx.Tx) error {
		c, e := r.loadChat(ctx, tx, chatID, true)
		if e != nil {
			return e
		}
		if c.Status == domain.StatusClosed && msg.AuthorType != domain.AuthorSystem {
			return ErrClosed
		}
		if msg.ClientID != "" {
			e = tx.QueryRow(ctx, `SELECT id, created_at FROM support_chat_messages
				WHERE chat_id = $1::uuid AND author_type = $2 AND client_id = $3`,
				chatID, string(msg.AuthorType), msg.ClientID).Scan(&out.ID, &out.CreatedAt)
			if e == nil {
				out = existing(msg, out)
				chat, duplicate = c, true
				return nil
			}
			if !errors.Is(e, pgx.ErrNoRows) {
				return e
			}
		}
		var clientID *string
		if msg.ClientID != "" {
			clientID = &msg.ClientID
		}
		if e = tx.QueryRow(ctx, `INSERT INTO support_chat_messages (chat_id, author_type, author_id, author_name, body, client_id, created_at)
			VALUES ($1::uuid, $2, $3, $4, $5, $6, $7) RETURNING id, created_at`,
			chatID, string(msg.AuthorType), msg.AuthorID, msg.AuthorName, msg.Body, clientID, now).Scan(&out.ID, &out.CreatedAt); e != nil {
			return e
		}
		out = existing(msg, out)
		out.ChatID = chatID
		if e = r.attach(ctx, tx, &out, msg.AttachmentIDs); e != nil {
			return e
		}
		switch msg.AuthorType {
		case domain.AuthorCustomer:
			_, e = tx.Exec(ctx, `UPDATE support_chats SET last_message_at = $2, customer_seen_at = $2,
				awaiting_customer_since = NULL, updated_at = $2 WHERE id = $1::uuid`, chatID, now)
		case domain.AuthorAgent:
			_, e = tx.Exec(ctx, `UPDATE support_chats SET last_message_at = $2, agent_seen_at = $2, updated_at = $2,
				awaiting_customer_since = COALESCE(awaiting_customer_since, $2) WHERE id = $1::uuid`, chatID, now)
		default:
			_, e = tx.Exec(ctx, `UPDATE support_chats SET last_message_at = $2, updated_at = $2 WHERE id = $1::uuid`, chatID, now)
		}
		if e != nil {
			return e
		}
		if chat, e = r.loadChat(ctx, tx, chatID, false); e != nil {
			return e
		}
		return r.emit(ctx, tx, now, chat, domain.EventMessage, map[string]any{"message": out})
	})
	return out, chat, duplicate, err
}

func existing(in, stored domain.Message) domain.Message {
	in.ID, in.CreatedAt = stored.ID, stored.CreatedAt
	return in
}

// Messages returns a chat's history after the given message id, oldest first.
func (r *Repository) Messages(ctx context.Context, chatID string, afterID int64, limit int) ([]domain.Message, error) {
	if !validUUID(chatID) {
		return nil, ErrNotFound
	}
	rows, err := r.pool.Query(ctx, `SELECT id, chat_id::text, author_type, author_id, author_name, body, COALESCE(client_id, ''), created_at
		FROM support_chat_messages WHERE chat_id = $1::uuid AND id > $2 ORDER BY id LIMIT $3`, chatID, afterID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []domain.Message{}
	for rows.Next() {
		var m domain.Message
		var at string
		if err := rows.Scan(&m.ID, &m.ChatID, &at, &m.AuthorID, &m.AuthorName, &m.Body, &m.ClientID, &m.CreatedAt); err != nil {
			return nil, err
		}
		m.AuthorType = domain.AuthorType(at)
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, r.hydrate(ctx, out)
}

// Agent identifies who is acting on the operator side.
type Agent struct{ ID, Name string }

// Accept claims a specific queued chat. Exactly one concurrent caller wins; the rest get ErrNotQueued.
func (r *Repository) Accept(ctx context.Context, chatID string, a Agent, now time.Time) (domain.Chat, error) {
	if !validUUID(chatID) {
		return domain.Chat{}, ErrNotFound
	}
	var out domain.Chat
	err := r.inTx(ctx, func(tx pgx.Tx) error {
		if err := r.guardAgent(ctx, tx, a); err != nil {
			return err
		}
		var id string
		err := tx.QueryRow(ctx, `UPDATE support_chats SET status = 'active', assignee_id = $2, assignee_name = $3,
			accepted_at = $4, agent_seen_at = $4, awaiting_customer_since = NULL, updated_at = $4
			WHERE id = $1::uuid AND status = 'queued' RETURNING id::text`, chatID, a.ID, a.Name, now).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return r.whyNotQueued(ctx, tx, chatID)
		}
		if err != nil {
			return err
		}
		return r.finishAccept(ctx, tx, id, a, now, &out)
	})
	return out, err
}

// AcceptNext claims the oldest waiting chat in the environment, optionally for one product.
func (r *Repository) AcceptNext(ctx context.Context, env domain.Environment, product string, a Agent, now time.Time) (domain.Chat, error) {
	var out domain.Chat
	err := r.inTx(ctx, func(tx pgx.Tx) error {
		if err := r.guardAgent(ctx, tx, a); err != nil {
			return err
		}
		var id string
		err := tx.QueryRow(ctx, `WITH next AS (
				SELECT id FROM support_chats WHERE environment = $1 AND status = 'queued' AND ($2 = '' OR product_id = $2)
				ORDER BY queued_at, id FOR UPDATE SKIP LOCKED LIMIT 1)
			UPDATE support_chats c SET status = 'active', assignee_id = $3, assignee_name = $4,
				accepted_at = $5, agent_seen_at = $5, awaiting_customer_since = NULL, updated_at = $5
			FROM next WHERE c.id = next.id RETURNING c.id::text`, string(env), product, a.ID, a.Name, now).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrQueueEmpty
		}
		if err != nil {
			return err
		}
		return r.finishAccept(ctx, tx, id, a, now, &out)
	})
	return out, err
}

// guardAgent serialises one agent's accepts so the active-chat cap cannot be raced past.
func (r *Repository) guardAgent(ctx context.Context, tx pgx.Tx, a Agent) error {
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, "supportchat:"+a.ID); err != nil {
		return err
	}
	var n int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM support_chats WHERE assignee_id = $1 AND status = 'active'`, a.ID).Scan(&n); err != nil {
		return err
	}
	if n >= r.limits.MaxActive {
		return ErrAgentAtLimit
	}
	return nil
}

func (r *Repository) finishAccept(ctx context.Context, tx pgx.Tx, id string, a Agent, now time.Time, out *domain.Chat) error {
	c, err := r.loadChat(ctx, tx, id, false)
	if err != nil {
		return err
	}
	if err := r.emit(ctx, tx, now, c, domain.EventChatAccepted, nil); err != nil {
		return err
	}
	*out = c
	return nil
}

func (r *Repository) whyNotQueued(ctx context.Context, q querier, id string) error {
	var status string
	err := q.QueryRow(ctx, `SELECT status FROM support_chats WHERE id = $1::uuid`, id).Scan(&status)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if status == string(domain.StatusClosed) {
		return ErrClosed
	}
	return ErrNotQueued
}

// Release puts an active chat back at its original place in the queue so another agent can take it.
func (r *Repository) Release(ctx context.Context, chatID string, a Agent, now time.Time) (domain.Chat, error) {
	return r.leave(ctx, chatID, a, now, func(ctx context.Context, tx pgx.Tx, c domain.Chat) (domain.Chat, error) {
		if _, err := tx.Exec(ctx, `UPDATE support_chats SET status = 'queued', assignee_id = NULL, assignee_name = NULL,
			accepted_at = NULL, awaiting_customer_since = NULL, updated_at = $2 WHERE id = $1::uuid`, c.ID, now); err != nil {
			return c, err
		}
		c, err := r.loadChat(ctx, tx, c.ID, false)
		if err != nil {
			return c, err
		}
		return c, r.emit(ctx, tx, now, c, domain.EventChatReleased, nil)
	})
}

// CloseByAgent resolves an active chat.
func (r *Repository) CloseByAgent(ctx context.Context, chatID string, a Agent, now time.Time) (domain.Chat, error) {
	return r.leave(ctx, chatID, a, now, func(ctx context.Context, tx pgx.Tx, c domain.Chat) (domain.Chat, error) {
		return r.closeLocked(ctx, tx, c, domain.CloseResolved, now)
	})
}

func (r *Repository) leave(ctx context.Context, chatID string, a Agent, now time.Time,
	fn func(context.Context, pgx.Tx, domain.Chat) (domain.Chat, error)) (domain.Chat, error) {
	if !validUUID(chatID) {
		return domain.Chat{}, ErrNotFound
	}
	var out domain.Chat
	err := r.inTx(ctx, func(tx pgx.Tx) error {
		c, err := r.loadChat(ctx, tx, chatID, true)
		if err != nil {
			return err
		}
		switch {
		case c.Status == domain.StatusClosed:
			return ErrClosed
		case c.Status != domain.StatusActive:
			return ErrNotActive
		case c.AssigneeID != a.ID:
			return ErrNotAssignee
		}
		out, err = fn(ctx, tx, c)
		return err
	})
	return out, err
}

// CloseByCustomer ends the requester's own chat, queued or active.
func (r *Repository) CloseByCustomer(ctx context.Context, chatID string, now time.Time) (domain.Chat, error) {
	if !validUUID(chatID) {
		return domain.Chat{}, ErrNotFound
	}
	var out domain.Chat
	err := r.inTx(ctx, func(tx pgx.Tx) error {
		c, err := r.loadChat(ctx, tx, chatID, true)
		if err != nil {
			return err
		}
		if c.Status == domain.StatusClosed {
			out = c
			return nil
		}
		out, err = r.closeLocked(ctx, tx, c, domain.CloseCustomerClosed, now)
		return err
	})
	return out, err
}

func (r *Repository) closeLocked(ctx context.Context, tx pgx.Tx, c domain.Chat, reason domain.CloseReason, now time.Time) (domain.Chat, error) {
	if _, err := tx.Exec(ctx, `UPDATE support_chats SET status = 'closed', close_reason = $2, closed_at = $3,
		awaiting_customer_since = NULL, updated_at = $3 WHERE id = $1::uuid`, c.ID, string(reason), now); err != nil {
		return c, err
	}
	c, err := r.loadChat(ctx, tx, c.ID, false)
	if err != nil {
		return c, err
	}
	return c, r.emit(ctx, tx, now, c, domain.EventChatClosed, nil)
}

// Touch records that a party is present, emitting a presence event only when it was away.
func (r *Repository) Touch(ctx context.Context, chatID string, party domain.AuthorType, now time.Time) error {
	if !validUUID(chatID) {
		return ErrNotFound
	}
	col := "customer_seen_at"
	if party == domain.AuthorAgent {
		col = "agent_seen_at"
	}
	return r.inTx(ctx, func(tx pgx.Tx) error {
		var prev *time.Time
		err := tx.QueryRow(ctx, `SELECT `+col+` FROM support_chats WHERE id = $1::uuid AND status <> 'closed' FOR UPDATE`, chatID).Scan(&prev)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE support_chats SET `+col+` = $2 WHERE id = $1::uuid`, chatID, now); err != nil {
			return err
		}
		if prev != nil && now.Sub(*prev) < domain.PresenceWindow/3 {
			return nil
		}
		c, err := r.loadChat(ctx, tx, chatID, false)
		if err != nil {
			return err
		}
		return r.emit(ctx, tx, now, c, domain.EventPresence, map[string]any{"party": party, "seen_at": now})
	})
}

// Typing records a transient typing signal.
func (r *Repository) Typing(ctx context.Context, chatID string, party domain.AuthorType, name string, on bool, now time.Time) error {
	c, err := r.Get(ctx, chatID)
	if err != nil {
		return err
	}
	if c.Status == domain.StatusClosed {
		return ErrClosed
	}
	return r.inTx(ctx, func(tx pgx.Tx) error {
		return r.emit(ctx, tx, now, c, domain.EventTyping, map[string]any{"party": party, "name": name, "typing": on})
	})
}
