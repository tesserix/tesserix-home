package repository

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/domain"
)

var (
	ErrTooManyAttachments = errors.New("too many attachments")
	ErrAttachmentNotReady = errors.New("attachment not usable")
)

const attachmentColumns = `id::text, chat_id::text, message_id, filename, content_type, size_bytes, status, created_at,
	product_id, environment, tenant_id, uploader_type, object_key, COALESCE(version_id, '')`

func scanAttachment(row pgx.Row) (domain.Attachment, error) {
	var a domain.Attachment
	var status, env, up string
	err := row.Scan(&a.ID, &a.ChatID, &a.MessageID, &a.Filename, &a.ContentType, &a.SizeBytes, &status, &a.CreatedAt,
		&a.Product, &env, &a.TenantID, &up, &a.ObjectKey, &a.VersionID)
	a.Status, a.Environment, a.UploaderType = domain.AttachmentStatus(status), domain.Environment(env), domain.AuthorType(up)
	return a, err
}

// NewAttachment reserves an upload slot in an open chat, bounded per chat.
func (r *Repository) NewAttachment(ctx context.Context, a domain.Attachment, now time.Time) (domain.Attachment, error) {
	if !validUUID(a.ChatID) {
		return a, ErrNotFound
	}
	err := r.inTx(ctx, func(tx pgx.Tx) error {
		c, e := r.loadChat(ctx, tx, a.ChatID, true)
		if e != nil {
			return e
		}
		if c.Status == domain.StatusClosed {
			return ErrClosed
		}
		var n int
		if e = tx.QueryRow(ctx, `SELECT count(*) FROM support_chat_attachments WHERE chat_id = $1::uuid AND status <> 'rejected'`, a.ChatID).Scan(&n); e != nil {
			return e
		}
		if n >= domain.MaxAttachmentsPerChat {
			return ErrTooManyAttachments
		}
		a.Product, a.Environment, a.TenantID = c.Product, c.Environment, c.TenantID
		a.Status = domain.AttachPending
		return tx.QueryRow(ctx, `INSERT INTO support_chat_attachments
			(id, chat_id, product_id, environment, tenant_id, uploader_type, filename, content_type, size_bytes, object_key, created_at)
			VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING created_at`,
			a.ID, a.ChatID, a.Product, string(a.Environment), a.TenantID, string(a.UploaderType), a.Filename, a.ContentType, a.SizeBytes, a.ObjectKey, now).Scan(&a.CreatedAt)
	})
	return a, err
}

// Attachment loads one attachment of a chat; an id from another chat is not found.
func (r *Repository) Attachment(ctx context.Context, chatID, id string) (domain.Attachment, error) {
	if !validUUID(chatID) || !validUUID(id) {
		return domain.Attachment{}, ErrNotFound
	}
	a, err := scanAttachment(r.pool.QueryRow(ctx, `SELECT `+attachmentColumns+` FROM support_chat_attachments WHERE id = $1::uuid AND chat_id = $2::uuid`, id, chatID))
	if errors.Is(err, pgx.ErrNoRows) {
		return a, ErrNotFound
	}
	return a, err
}

// MoveAttachment changes status only from the expected one, so two racing checks cannot both win.
// Moving to scanning pins the object version that was inspected; later overwrites are never served.
func (r *Repository) MoveAttachment(ctx context.Context, id string, from, to domain.AttachmentStatus, version string, now time.Time) (bool, error) {
	tag, err := r.pool.Exec(ctx, `UPDATE support_chat_attachments SET status = $3,
		uploaded_at = CASE WHEN $3 = 'scanning' THEN $4 ELSE uploaded_at END,
		version_id = CASE WHEN $3 = 'scanning' THEN $5 ELSE version_id END
		WHERE id = $1::uuid AND status = $2`, id, string(from), string(to), now, version)
	return err == nil && tag.RowsAffected() == 1, err
}

// attach binds uploaded attachments to a message: same chat, same side, unattached, scanning or clean.
func (r *Repository) attach(ctx context.Context, tx pgx.Tx, m *domain.Message, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	if len(ids) > domain.MaxAttachmentsPerMessage {
		return ErrTooManyAttachments
	}
	for _, id := range ids {
		if !validUUID(id) {
			return ErrAttachmentNotReady
		}
	}
	tag, err := tx.Exec(ctx, `UPDATE support_chat_attachments SET message_id = $1 WHERE id = ANY($2::uuid[]) AND chat_id = $3::uuid
		AND message_id IS NULL AND uploader_type = $4 AND status IN ('scanning', 'clean')`, m.ID, ids, m.ChatID, string(m.AuthorType))
	if err != nil {
		return err
	}
	if int(tag.RowsAffected()) != len(ids) {
		return ErrAttachmentNotReady
	}
	rows, err := tx.Query(ctx, `SELECT `+attachmentColumns+` FROM support_chat_attachments WHERE message_id = $1 ORDER BY created_at, id`, m.ID)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		a, e := scanAttachment(rows)
		if e != nil {
			return e
		}
		m.Attachments = append(m.Attachments, a)
	}
	return rows.Err()
}

// hydrate fills Attachments for a page of messages in one query.
func (r *Repository) hydrate(ctx context.Context, msgs []domain.Message) error {
	if len(msgs) == 0 {
		return nil
	}
	ids := make([]int64, len(msgs))
	at := map[int64]int{}
	for i, m := range msgs {
		ids[i], at[m.ID] = m.ID, i
	}
	rows, err := r.pool.Query(ctx, `SELECT `+attachmentColumns+` FROM support_chat_attachments WHERE message_id = ANY($1) ORDER BY created_at, id`, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		a, e := scanAttachment(rows)
		if e != nil {
			return e
		}
		i := at[*a.MessageID]
		msgs[i].Attachments = append(msgs[i].Attachments, a)
	}
	return rows.Err()
}

// PurgeOrphans removes uploads that were never sent, returning their object keys for deletion.
func (r *Repository) PurgeOrphans(ctx context.Context, now time.Time) ([]string, error) {
	rows, err := r.pool.Query(ctx, `DELETE FROM support_chat_attachments WHERE message_id IS NULL AND created_at <= $1 RETURNING object_key`, now.Add(-domain.OrphanTTL))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var keys []string
	for rows.Next() {
		var k string
		if err := rows.Scan(&k); err != nil {
			return nil, err
		}
		keys = append(keys, k)
	}
	return keys, rows.Err()
}
