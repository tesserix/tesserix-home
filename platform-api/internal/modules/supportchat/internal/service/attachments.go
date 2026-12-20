package service

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"time"

	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/domain"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/repository"
	"github.com/tesserix/tesserix-home/platform-api/internal/modules/supportchat/internal/storage"
)

const (
	uploadTTL    = 10 * time.Minute
	downloadTTL  = 2 * time.Minute
	scanDeadline = 20 * time.Minute
	sniffBytes   = 512
)

// ErrNotConfigured means this deployment has no attachment bucket.
var ErrNotConfigured = errors.New("attachments are not configured")

type Upload struct {
	Attachment domain.Attachment `json:"attachment"`
	URL        string            `json:"upload_url"`
	Headers    map[string]string `json:"upload_headers"`
	ExpiresIn  int               `json:"expires_in"`
}

type Download struct {
	URL       string `json:"url"`
	ExpiresIn int    `json:"expires_in"`
}

func newID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	b[6], b[8] = b[6]&0x0f|0x40, b[8]&0x3f|0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}

// objectKey is chosen here from verified chat fields; nothing client-supplied reaches the path.
func objectKey(c domain.Chat, id string) string {
	return fmt.Sprintf("chat/%s/%s/%s/%s/%s", c.Environment, c.Product, c.TenantID, c.ID, id)
}

func (s *Service) newUpload(ctx context.Context, chat domain.Chat, by domain.AuthorType, filename, contentType string, size int64) (Upload, error) {
	if s.store == nil {
		return Upload{}, ErrNotConfigured
	}
	if chat.Status == domain.StatusClosed {
		return Upload{}, repository.ErrClosed
	}
	kind, name, err := domain.Validate(filename, contentType, size)
	if err != nil {
		return Upload{}, refuse("%s", err.Error())
	}
	id := newID()
	a, err := s.repo.NewAttachment(ctx, domain.Attachment{
		ID: id, ChatID: chat.ID, Filename: name, ContentType: kind.ContentType, SizeBytes: size,
		UploaderType: by, ObjectKey: objectKey(chat, id),
	}, s.now())
	if errors.Is(err, repository.ErrTooManyAttachments) {
		return Upload{}, refuse("this chat has reached its limit of %d attachments", domain.MaxAttachmentsPerChat)
	}
	if err != nil {
		return Upload{}, err
	}
	url, headers, err := s.store.PresignPut(ctx, a.ObjectKey, a.ContentType, a.SizeBytes, uploadTTL)
	if err != nil {
		return Upload{}, err
	}
	return Upload{Attachment: a, URL: url, Headers: headers, ExpiresIn: int(uploadTTL.Seconds())}, nil
}

// complete verifies what actually landed in the bucket, then hands the object to the scanner.
func (s *Service) complete(ctx context.Context, a domain.Attachment, by domain.AuthorType) (domain.Attachment, error) {
	if s.store == nil {
		return a, ErrNotConfigured
	}
	if a.UploaderType != by {
		return a, repository.ErrNotFound
	}
	if a.Status != domain.AttachPending {
		return s.refresh(ctx, a)
	}
	reject := func(why string) (domain.Attachment, error) {
		_, _ = s.repo.MoveAttachment(ctx, a.ID, domain.AttachPending, domain.AttachRejected, "", s.now())
		_ = s.store.Delete(ctx, a.ObjectKey)
		return a, refuse("%s", why)
	}
	info, err := s.store.Stat(ctx, a.ObjectKey)
	if errors.Is(err, storage.ErrMissing) {
		return a, refuse("the upload has not arrived; try again")
	}
	if err != nil {
		return a, err
	}
	if info.Size != a.SizeBytes {
		return reject("the uploaded file does not match its declared size")
	}
	head, err := s.store.Head(ctx, a.ObjectKey, info.VersionID, sniffBytes)
	if err != nil {
		return a, err
	}
	if !domain.SniffMatches(a.ContentType, head) {
		return reject("the file content does not match its type")
	}
	if _, err = s.repo.MoveAttachment(ctx, a.ID, domain.AttachPending, domain.AttachScanning, info.VersionID, s.now()); err != nil {
		return a, err
	}
	a.Status, a.VersionID = domain.AttachScanning, info.VersionID
	return s.refresh(ctx, a)
}

// refresh resolves a scanning attachment from the scanner's tag. No verdict past the deadline fails closed.
func (s *Service) refresh(ctx context.Context, a domain.Attachment) (domain.Attachment, error) {
	if a.Status != domain.AttachScanning || s.store == nil {
		return a, nil
	}
	verdict, err := s.store.ScanStatus(ctx, a.ObjectKey, a.VersionID)
	if err != nil && !errors.Is(err, storage.ErrMissing) {
		return a, err
	}
	to := domain.AttachScanning
	switch {
	case errors.Is(err, storage.ErrMissing):
		to = domain.AttachRejected
	case verdict == storage.ScanClean:
		to = domain.AttachClean
	case verdict != "":
		to = domain.AttachBlocked
	case s.now().Sub(a.CreatedAt) > scanDeadline:
		to = domain.AttachBlocked
	}
	if to == domain.AttachScanning {
		return a, nil
	}
	if _, err = s.repo.MoveAttachment(ctx, a.ID, domain.AttachScanning, to, "", s.now()); err != nil {
		return a, err
	}
	if to != domain.AttachClean {
		_ = s.store.Delete(ctx, a.ObjectKey)
	}
	a.Status = to
	return a, nil
}

func (s *Service) download(ctx context.Context, a domain.Attachment) (Download, error) {
	if s.store == nil {
		return Download{}, ErrNotConfigured
	}
	a, err := s.refresh(ctx, a)
	if err != nil {
		return Download{}, err
	}
	switch a.Status {
	case domain.AttachClean:
	case domain.AttachBlocked:
		return Download{}, refuse("this file was blocked by the security scan")
	case domain.AttachRejected:
		return Download{}, refuse("this file was rejected")
	default:
		return Download{}, refuse("this file is still being checked; try again in a moment")
	}
	url, err := s.store.PresignGet(ctx, a.ObjectKey, a.VersionID, a.Filename, a.ContentType, downloadTTL)
	return Download{URL: url, ExpiresIn: int(downloadTTL.Seconds())}, err
}

// ----- customer side -----

func (s *Service) CustomerUpload(ctx context.Context, c Caller, chatID, filename, contentType string, size int64) (Upload, error) {
	chat, err := s.owned(ctx, c, chatID)
	if err != nil {
		return Upload{}, err
	}
	return s.newUpload(ctx, chat, domain.AuthorCustomer, filename, contentType, size)
}

func (s *Service) CustomerAttachment(ctx context.Context, c Caller, chatID, id string, complete bool) (domain.Attachment, error) {
	if _, err := s.owned(ctx, c, chatID); err != nil {
		return domain.Attachment{}, err
	}
	a, err := s.repo.Attachment(ctx, chatID, id)
	if err != nil {
		return a, err
	}
	if complete {
		return s.complete(ctx, a, domain.AuthorCustomer)
	}
	return s.refresh(ctx, a)
}

func (s *Service) CustomerDownload(ctx context.Context, c Caller, chatID, id string) (Download, error) {
	if _, err := s.owned(ctx, c, chatID); err != nil {
		return Download{}, err
	}
	a, err := s.repo.Attachment(ctx, chatID, id)
	if err != nil {
		return Download{}, err
	}
	return s.download(ctx, a)
}

// ----- operator side -----

func (s *Service) assigned(ctx context.Context, chatID string, a repository.Agent) (domain.Chat, error) {
	a, err := agent(a)
	if err != nil {
		return domain.Chat{}, err
	}
	chat, err := s.repo.Get(ctx, chatID)
	if err != nil {
		return chat, err
	}
	if chat.Status == domain.StatusClosed {
		return chat, repository.ErrClosed
	}
	if chat.Status != domain.StatusActive || chat.AssigneeID != a.ID {
		return chat, refuse("accept this chat before attaching files")
	}
	return chat, nil
}

func (s *Service) AgentUpload(ctx context.Context, chatID, filename, contentType string, size int64, a repository.Agent) (Upload, error) {
	chat, err := s.assigned(ctx, chatID, a)
	if err != nil {
		return Upload{}, err
	}
	return s.newUpload(ctx, chat, domain.AuthorAgent, filename, contentType, size)
}

func (s *Service) AgentAttachment(ctx context.Context, chatID, id string, complete bool, a repository.Agent) (domain.Attachment, error) {
	att, err := s.repo.Attachment(ctx, chatID, id)
	if err != nil {
		return att, err
	}
	if complete {
		if _, err = s.assigned(ctx, chatID, a); err != nil {
			return att, err
		}
		return s.complete(ctx, att, domain.AuthorAgent)
	}
	return s.refresh(ctx, att)
}

func (s *Service) OperatorDownload(ctx context.Context, chatID, id string) (Download, error) {
	a, err := s.repo.Attachment(ctx, chatID, id)
	if err != nil {
		return Download{}, err
	}
	return s.download(ctx, a)
}
