package repository

import (
	"context"
	"encoding/json"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/domain"
)

var uuidRe = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

func validUUID(s string) bool { return uuidRe.MatchString(s) }

// Filter narrows a listing or an event stream. Zero fields match everything.
type Filter struct {
	Environment domain.Environment
	Product     string
	TenantID    string
	RequesterID string
	ChatID      string
	Statuses    []domain.Status
	AssigneeID  string
}

func (f Filter) where(args *[]any, alias string) string {
	var parts []string
	add := func(cond string, v any) {
		*args = append(*args, v)
		parts = append(parts, strings.ReplaceAll(cond, "$#", "$"+itoa(len(*args))))
	}
	if f.Environment != "" {
		add(alias+"environment = $#", string(f.Environment))
	}
	if f.Product != "" {
		add(alias+"product_id = $#", f.Product)
	}
	if f.TenantID != "" {
		add(alias+"tenant_id = $#", f.TenantID)
	}
	if f.RequesterID != "" {
		add(alias+"requester_id = $#", f.RequesterID)
	}
	if f.ChatID != "" {
		add(alias+"id = $#::uuid", f.ChatID)
	}
	if f.AssigneeID != "" {
		add(alias+"assignee_id = $#", f.AssigneeID)
	}
	if len(f.Statuses) > 0 {
		ss := make([]string, len(f.Statuses))
		for i, s := range f.Statuses {
			ss[i] = string(s)
		}
		add(alias+"status = ANY($#)", ss)
	}
	if len(parts) == 0 {
		return "TRUE"
	}
	return strings.Join(parts, " AND ")
}

func itoa(n int) string {
	const digits = "0123456789"
	if n < 10 {
		return string(digits[n])
	}
	return itoa(n/10) + string(digits[n%10])
}

// List returns chats matching the filter: queued oldest first, otherwise most recently active first.
func (r *Repository) List(ctx context.Context, f Filter, limit int) ([]domain.Chat, error) {
	args := []any{}
	cond := f.where(&args, "c.")
	args = append(args, limit)
	rows, err := r.pool.Query(ctx, `SELECT `+chatColumns+` FROM support_chats c WHERE `+cond+`
		ORDER BY (c.status = 'queued') DESC, CASE WHEN c.status = 'queued' THEN c.queued_at END ASC, c.last_message_at DESC, c.id
		LIMIT $`+itoa(len(args)), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []domain.Chat{}
	for rows.Next() {
		c, err := r.scanChat(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// Head is the newest event cursor; a client lists first, then streams from the head read before listing.
func (r *Repository) Head(ctx context.Context) (int64, error) {
	var seq int64
	err := r.pool.QueryRow(ctx, `SELECT COALESCE(max(seq), 0) FROM support_chat_events`).Scan(&seq)
	return seq, err
}

// Events returns events after the cursor, oldest first. A zero-event result means "nothing yet".
func (r *Repository) Events(ctx context.Context, f Filter, after int64, limit int) ([]domain.Event, error) {
	args := []any{after}
	cond := f.eventWhere(&args)
	args = append(args, limit)
	rows, err := r.pool.Query(ctx, `SELECT seq, chat_id::text, type, payload, created_at, product_id, environment, tenant_id
		FROM support_chat_events e WHERE seq > $1 AND `+cond+` ORDER BY seq LIMIT $`+itoa(len(args)), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []domain.Event{}
	for rows.Next() {
		var e domain.Event
		var t, env string
		var raw []byte
		if err := rows.Scan(&e.Seq, &e.ChatID, &t, &raw, &e.CreatedAt, &e.Product, &env, &e.TenantID); err != nil {
			return nil, err
		}
		e.Type, e.Environment, e.Payload = domain.EventType(t), domain.Environment(env), json.RawMessage(raw)
		out = append(out, e)
	}
	return out, rows.Err()
}

func (f Filter) eventWhere(args *[]any) string {
	var parts []string
	add := func(cond string, v any) {
		*args = append(*args, v)
		parts = append(parts, strings.ReplaceAll(cond, "$#", "$"+itoa(len(*args))))
	}
	if f.Environment != "" {
		add("e.environment = $#", string(f.Environment))
	}
	if f.Product != "" {
		add("e.product_id = $#", f.Product)
	}
	if f.TenantID != "" {
		add("e.tenant_id = $#", f.TenantID)
	}
	if f.ChatID != "" {
		add("e.chat_id = $#::uuid", f.ChatID)
	}
	if len(parts) == 0 {
		return "TRUE"
	}
	return strings.Join(parts, " AND ")
}

// SweepResult counts what one sweep changed.
type SweepResult struct{ TimedOut, Abandoned, Purged, EventsPurged int }

// Sweep closes chats whose customer went silent and deletes everything past retention.
func (r *Repository) Sweep(ctx context.Context, now time.Time) (SweepResult, error) {
	var res SweepResult
	err := r.inTx(ctx, func(tx pgx.Tx) error {
		n, err := r.sweepClosed(ctx, tx, now, domain.CloseCustomerTimeout,
			`status = 'active' AND awaiting_customer_since IS NOT NULL AND awaiting_customer_since <= $1`,
			now.Add(-r.limits.ReplyTimeout),
			"This chat was closed because there was no reply for 30 minutes. Start a new chat any time.")
		if err != nil {
			return err
		}
		res.TimedOut = n
		n, err = r.sweepClosed(ctx, tx, now, domain.CloseAbandoned,
			`status = 'queued' AND customer_seen_at <= $1`,
			now.Add(-r.limits.AbandonTimeout),
			"This chat was closed because the requester left the queue.")
		res.Abandoned = n
		return err
	})
	if err != nil {
		return res, err
	}
	tag, err := r.pool.Exec(ctx, `DELETE FROM support_chats WHERE status = 'closed' AND closed_at <= $1`, now.Add(-r.limits.Retention))
	if err != nil {
		return res, err
	}
	res.Purged = int(tag.RowsAffected())
	tag, err = r.pool.Exec(ctx, `DELETE FROM support_chat_events WHERE type IN ('typing', 'presence') AND created_at <= $1`, now.Add(-r.limits.EphemeralTTL))
	if err != nil {
		return res, err
	}
	res.EventsPurged = int(tag.RowsAffected())
	// Objects of unsent uploads expire with the bucket lifecycle rule.
	_, err = r.PurgeOrphans(ctx, now)
	return res, err
}

func (r *Repository) sweepClosed(ctx context.Context, tx pgx.Tx, now time.Time, reason domain.CloseReason, cond string, cutoff time.Time, notice string) (int, error) {
	rows, err := tx.Query(ctx, `SELECT id::text FROM support_chats WHERE `+cond+` ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 500`, cutoff)
	if err != nil {
		return 0, err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return 0, err
		}
		ids = append(ids, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}
	for _, id := range ids {
		c, err := r.loadChat(ctx, tx, id, false)
		if err != nil {
			return 0, err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO support_chat_messages (chat_id, author_type, author_name, body, created_at)
			VALUES ($1::uuid, 'system', 'Support', $2, $3)`, id, notice, now); err != nil {
			return 0, err
		}
		if _, err := r.closeLocked(ctx, tx, c, reason, now); err != nil {
			return 0, err
		}
	}
	return len(ids), nil
}
