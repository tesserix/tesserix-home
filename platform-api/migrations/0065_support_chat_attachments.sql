-- 0065_support_chat_attachments.sql
--
-- Files and screenshots attached to support chat messages. The bytes live in S3 under a server-generated,
-- tenant-prefixed key; a file is served only once the malware scan reports it clean. Rows cascade with their chat.

CREATE TABLE IF NOT EXISTS support_chat_attachments (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_id       uuid        NOT NULL REFERENCES support_chats (id) ON DELETE CASCADE,
  message_id    bigint      REFERENCES support_chat_messages (id) ON DELETE CASCADE,
  product_id    text        NOT NULL,
  environment   text        NOT NULL CHECK (environment IN ('production', 'development')),
  tenant_id     text        NOT NULL,
  uploader_type text        NOT NULL CHECK (uploader_type IN ('customer', 'agent')),
  filename      text        NOT NULL CHECK (char_length(filename) BETWEEN 1 AND 120),
  content_type  text        NOT NULL,
  size_bytes    bigint      NOT NULL CHECK (size_bytes > 0),
  object_key    text        NOT NULL UNIQUE,
  status        text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'scanning', 'clean', 'blocked', 'rejected')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  uploaded_at   timestamptz
);

CREATE INDEX IF NOT EXISTS support_chat_attachments_chat ON support_chat_attachments (chat_id);
CREATE INDEX IF NOT EXISTS support_chat_attachments_message ON support_chat_attachments (message_id) WHERE message_id IS NOT NULL;
-- Orphans (uploaded but never sent) are swept after an hour.
CREATE INDEX IF NOT EXISTS support_chat_attachments_orphans ON support_chat_attachments (created_at) WHERE message_id IS NULL;

-- A message may be only attachments; the service still refuses an empty message with none.
ALTER TABLE support_chat_messages DROP CONSTRAINT IF EXISTS support_chat_messages_body_check;
ALTER TABLE support_chat_messages ADD CONSTRAINT support_chat_messages_body_check CHECK (char_length(body) <= 4000);

-- The exact object version that was verified and scanned; downloads are pinned to it, so a later overwrite is never served.
ALTER TABLE support_chat_attachments ADD COLUMN IF NOT EXISTS version_id text;
