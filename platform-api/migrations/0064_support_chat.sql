-- 0064_support_chat.sql
--
-- Live support chat between a product's merchants and the platform support team.
-- Chats are tagged with the environment they came from; every row is deleted 30 days
-- after the chat closes (the purge sweep), and cascades take messages and events with it.

CREATE TABLE IF NOT EXISTS support_chats (
  id                      uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id              text        NOT NULL,
  environment             text        NOT NULL CHECK (environment IN ('production', 'development')),
  tenant_id               text        NOT NULL,
  tenant_name             text        NOT NULL,
  store_name              text        NOT NULL DEFAULT '',
  requester_id            text        NOT NULL,
  requester_name          text        NOT NULL,
  requester_email         text        NOT NULL DEFAULT '',
  status                  text        NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'active', 'closed')),
  close_reason            text        CHECK (close_reason IN ('resolved', 'customer_closed', 'customer_timeout', 'abandoned')),
  assignee_id             text,
  assignee_name           text,
  queued_at               timestamptz NOT NULL DEFAULT now(),
  accepted_at             timestamptz,
  closed_at               timestamptz,
  -- Set when the agent speaks last; cleared when the customer replies. Drives the 30-minute timeout.
  awaiting_customer_since timestamptz,
  customer_seen_at        timestamptz NOT NULL DEFAULT now(),
  agent_seen_at           timestamptz,
  last_message_at         timestamptz NOT NULL DEFAULT now(),
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT support_chats_closed_has_reason CHECK ((status = 'closed') = (close_reason IS NOT NULL AND closed_at IS NOT NULL)),
  CONSTRAINT support_chats_queued_has_no_assignee CHECK (status <> 'queued' OR assignee_id IS NULL),
  CONSTRAINT support_chats_active_has_assignee CHECK (status <> 'active' OR assignee_id IS NOT NULL)
);

-- One open chat per person per tenant: a second attempt resumes the first.
CREATE UNIQUE INDEX IF NOT EXISTS support_chats_one_open_per_requester
  ON support_chats (product_id, environment, tenant_id, requester_id) WHERE status <> 'closed';

-- The waiting queue, oldest first.
CREATE INDEX IF NOT EXISTS support_chats_queue
  ON support_chats (product_id, environment, queued_at, id) WHERE status = 'queued';

CREATE INDEX IF NOT EXISTS support_chats_assignee_active
  ON support_chats (assignee_id) WHERE status = 'active';

CREATE INDEX IF NOT EXISTS support_chats_requester
  ON support_chats (product_id, environment, tenant_id, requester_id, created_at DESC);

CREATE INDEX IF NOT EXISTS support_chats_closed_at
  ON support_chats (closed_at) WHERE status = 'closed';

CREATE TABLE IF NOT EXISTS support_chat_messages (
  id          bigserial   PRIMARY KEY,
  chat_id     uuid        NOT NULL REFERENCES support_chats (id) ON DELETE CASCADE,
  author_type text        NOT NULL CHECK (author_type IN ('customer', 'agent', 'system')),
  author_id   text        NOT NULL DEFAULT '',
  author_name text        NOT NULL DEFAULT '',
  body        text        NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
  -- The sender's own id for the message; makes a retried send a no-op.
  client_id   text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS support_chat_messages_chat ON support_chat_messages (chat_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS support_chat_messages_client_id
  ON support_chat_messages (chat_id, author_type, client_id) WHERE client_id IS NOT NULL;

-- Append-only log the long-poll streams tail. seq is the cursor clients resume from.
CREATE TABLE IF NOT EXISTS support_chat_events (
  seq         bigserial   PRIMARY KEY,
  product_id  text        NOT NULL,
  environment text        NOT NULL,
  tenant_id   text        NOT NULL,
  chat_id     uuid        NOT NULL REFERENCES support_chats (id) ON DELETE CASCADE,
  type        text        NOT NULL,
  payload     jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS support_chat_events_stream ON support_chat_events (environment, seq);
CREATE INDEX IF NOT EXISTS support_chat_events_chat ON support_chat_events (chat_id, seq);
CREATE INDEX IF NOT EXISTS support_chat_events_created ON support_chat_events (created_at);
