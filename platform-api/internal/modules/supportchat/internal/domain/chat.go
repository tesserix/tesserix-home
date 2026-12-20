// Package domain holds the support chat vocabulary: states, limits and the shapes that cross the wire.
package domain

import (
	"encoding/json"
	"time"
)

type Status string

const (
	StatusQueued Status = "queued"
	StatusActive Status = "active"
	StatusClosed Status = "closed"
)

type CloseReason string

const (
	CloseResolved        CloseReason = "resolved"
	CloseCustomerClosed  CloseReason = "customer_closed"
	CloseCustomerTimeout CloseReason = "customer_timeout"
	CloseAbandoned       CloseReason = "abandoned"
)

type AuthorType string

const (
	AuthorCustomer AuthorType = "customer"
	AuthorAgent    AuthorType = "agent"
	AuthorSystem   AuthorType = "system"
)

type Environment string

const (
	EnvProduction  Environment = "production"
	EnvDevelopment Environment = "development"
)

func (e Environment) Valid() bool { return e == EnvProduction || e == EnvDevelopment }

// Policy limits. Durations are injected into the service so tests can shrink them.
const (
	CustomerReplyTimeout = 30 * time.Minute
	QueueAbandonTimeout  = 30 * time.Minute
	Retention            = 30 * 24 * time.Hour
	EphemeralEventTTL    = time.Hour
	PresenceWindow       = 60 * time.Second
	MaxBody              = 4000
	MaxActivePerAgent    = 5
)

// Chat is a conversation as both sides see it. Operator-only fields are filtered by the service.
type Chat struct {
	ID             string      `json:"id"`
	Product        string      `json:"product"`
	Environment    Environment `json:"environment"`
	TenantID       string      `json:"tenant_id"`
	TenantName     string      `json:"tenant_name"`
	StoreName      string      `json:"store_name"`
	RequesterID    string      `json:"requester_id"`
	RequesterName  string      `json:"requester_name"`
	RequesterEmail string      `json:"requester_email,omitempty"`
	Status         Status      `json:"status"`
	CloseReason    CloseReason `json:"close_reason,omitempty"`
	AssigneeID     string      `json:"assignee_id,omitempty"`
	AssigneeName   string      `json:"assignee_name,omitempty"`
	QueuePosition  int         `json:"queue_position,omitempty"`
	QueuedAt       time.Time   `json:"queued_at"`
	AcceptedAt     *time.Time  `json:"accepted_at,omitempty"`
	ClosedAt       *time.Time  `json:"closed_at,omitempty"`
	CustomerSeenAt time.Time   `json:"customer_seen_at"`
	AgentSeenAt    *time.Time  `json:"agent_seen_at,omitempty"`
	LastMessageAt  time.Time   `json:"last_message_at"`
	LastMessage    string      `json:"last_message,omitempty"`
	// ReplyDeadline is when the chat auto-closes if the customer stays silent.
	ReplyDeadline *time.Time `json:"reply_deadline,omitempty"`
	CreatedAt     time.Time  `json:"created_at"`
	// internal, never serialised
	AwaitingCustomerSince *time.Time `json:"-"`
}

type Message struct {
	ID         int64      `json:"id"`
	ChatID     string     `json:"chat_id"`
	AuthorType AuthorType `json:"author_type"`
	AuthorID   string     `json:"author_id,omitempty"`
	AuthorName string     `json:"author_name"`
	Body       string     `json:"body"`
	ClientID   string     `json:"client_id,omitempty"`
	CreatedAt  time.Time  `json:"created_at"`
	// Attachments are metadata only; bytes are fetched through a presigned download once scanned clean.
	Attachments []Attachment `json:"attachments,omitempty"`
	// AttachmentIDs is input to Post and never serialised.
	AttachmentIDs []string `json:"-"`
}

type EventType string

const (
	EventChatCreated   EventType = "chat.created"
	EventChatAccepted  EventType = "chat.accepted"
	EventChatReleased  EventType = "chat.released"
	EventChatClosed    EventType = "chat.closed"
	EventMessage       EventType = "message.created"
	EventTyping        EventType = "typing"
	EventPresence      EventType = "presence"
	EventQueueChanged  EventType = "queue.changed"
	EventChatAbandoned EventType = "chat.abandoned"
)

// Ephemeral events carry no history worth keeping and are purged early.
func (t EventType) Ephemeral() bool { return t == EventTyping || t == EventPresence }

type Event struct {
	Seq       int64           `json:"seq"`
	ChatID    string          `json:"chat_id"`
	Type      EventType       `json:"type"`
	Payload   json.RawMessage `json:"payload"`
	CreatedAt time.Time       `json:"created_at"`
	// internal routing fields
	Product     string      `json:"-"`
	Environment Environment `json:"-"`
	TenantID    string      `json:"-"`
}
