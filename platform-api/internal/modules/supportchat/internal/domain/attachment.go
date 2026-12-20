package domain

import (
	"bytes"
	"fmt"
	"path"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

type AttachmentStatus string

const (
	AttachPending  AttachmentStatus = "pending"
	AttachScanning AttachmentStatus = "scanning"
	AttachClean    AttachmentStatus = "clean"
	AttachBlocked  AttachmentStatus = "blocked"
	AttachRejected AttachmentStatus = "rejected"
)

const (
	MaxAttachmentsPerMessage = 5
	MaxAttachmentsPerChat    = 20
	OrphanTTL                = time.Hour
)

// FileKind is one allowed file type: extension, the content type we store and serve, and its size cap.
type FileKind struct {
	Ext         string
	ContentType string
	MaxBytes    int64
}

const mb = 1 << 20

// Allowed is the whole allowlist. Anything else (svg, html, archives, executables) is refused.
var Allowed = []FileKind{
	{".png", "image/png", 5 * mb},
	{".jpg", "image/jpeg", 5 * mb},
	{".jpeg", "image/jpeg", 5 * mb},
	{".gif", "image/gif", 5 * mb},
	{".webp", "image/webp", 5 * mb},
	{".pdf", "application/pdf", 10 * mb},
	{".txt", "text/plain", 1 * mb},
	{".csv", "text/csv", 2 * mb},
}

type Attachment struct {
	ID          string           `json:"id"`
	ChatID      string           `json:"chat_id"`
	MessageID   *int64           `json:"message_id,omitempty"`
	Filename    string           `json:"filename"`
	ContentType string           `json:"content_type"`
	SizeBytes   int64            `json:"size_bytes"`
	Status      AttachmentStatus `json:"status"`
	CreatedAt   time.Time        `json:"created_at"`
	// internal, never serialised
	Product      string      `json:"-"`
	Environment  Environment `json:"-"`
	TenantID     string      `json:"-"`
	UploaderType AuthorType  `json:"-"`
	ObjectKey    string      `json:"-"`
	VersionID    string      `json:"-"`
}

// Validate checks a declared upload against the allowlist and returns the kind to store it as.
func Validate(filename, contentType string, size int64) (FileKind, string, error) {
	clean := SanitizeFilename(filename)
	if clean == "" {
		return FileKind{}, "", fmt.Errorf("a file needs a name")
	}
	ext := strings.ToLower(path.Ext(clean))
	for _, k := range Allowed {
		if k.Ext != ext {
			continue
		}
		if !strings.EqualFold(strings.TrimSpace(strings.Split(contentType, ";")[0]), k.ContentType) {
			return FileKind{}, "", fmt.Errorf("the file type does not match its extension")
		}
		if size <= 0 {
			return FileKind{}, "", fmt.Errorf("the file is empty")
		}
		if size > k.MaxBytes {
			return FileKind{}, "", fmt.Errorf("%s files can be at most %d MB", ext, k.MaxBytes/mb)
		}
		return k, clean, nil
	}
	return FileKind{}, "", fmt.Errorf("this file type is not allowed; send png, jpg, gif, webp, pdf, txt or csv")
}

// SanitizeFilename keeps a display-safe base name: no paths, control characters or leading dots.
func SanitizeFilename(name string) string {
	name = strings.ReplaceAll(name, "\\", "/")
	name = path.Base(name)
	var b strings.Builder
	for _, r := range name {
		switch {
		case unicode.IsControl(r), r == '"', r == '<', r == '>', r == '|', r == '?', r == '*', r == ':':
		default:
			b.WriteRune(r)
		}
	}
	out := strings.TrimLeft(strings.TrimSpace(b.String()), ".")
	if out == "." || out == "/" {
		return ""
	}
	if utf8.RuneCountInString(out) > 120 {
		ext := path.Ext(out)
		runes := []rune(strings.TrimSuffix(out, ext))
		out = string(runes[:120-utf8.RuneCountInString(ext)]) + ext
	}
	return out
}

// SniffMatches reports whether the leading bytes of a file really are the declared content type.
func SniffMatches(contentType string, head []byte) bool {
	switch contentType {
	case "image/png":
		return bytes.HasPrefix(head, []byte("\x89PNG\r\n\x1a\n"))
	case "image/jpeg":
		return bytes.HasPrefix(head, []byte{0xFF, 0xD8, 0xFF})
	case "image/gif":
		return bytes.HasPrefix(head, []byte("GIF87a")) || bytes.HasPrefix(head, []byte("GIF89a"))
	case "image/webp":
		return len(head) >= 12 && bytes.HasPrefix(head, []byte("RIFF")) && bytes.Equal(head[8:12], []byte("WEBP"))
	case "application/pdf":
		return bytes.HasPrefix(bytes.TrimLeft(head, "\xef\xbb\xbf"), []byte("%PDF-"))
	case "text/plain", "text/csv":
		return utf8.Valid(head) && !bytes.ContainsRune(head, 0) && !looksLikeMarkup(head)
	}
	return false
}

// looksLikeMarkup keeps html and script payloads out of a "text" file that a browser might render.
func looksLikeMarkup(head []byte) bool {
	t := strings.ToLower(strings.TrimSpace(string(head)))
	return strings.HasPrefix(t, "<") || strings.HasPrefix(t, "<!doctype") || strings.Contains(t, "<script")
}
