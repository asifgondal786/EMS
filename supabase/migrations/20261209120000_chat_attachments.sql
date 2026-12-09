BEGIN;

CREATE TABLE IF NOT EXISTS public.chat_attachment_quotas (
  user_id BIGINT PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  bytes_used BIGINT NOT NULL DEFAULT 0 CHECK (bytes_used >= 0)
);

CREATE TABLE IF NOT EXISTS public.chat_attachments (
  id TEXT PRIMARY KEY,
  message_id BIGINT REFERENCES public.messages(id),
  channel_id BIGINT NOT NULL REFERENCES public.channels(id),
  uploader_id BIGINT NOT NULL REFERENCES public.users(id),
  storage_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('image','pdf')),
  mime TEXT NOT NULL CHECK (mime IN ('image/jpeg','image/png','image/webp','application/pdf')),
  size BIGINT NOT NULL CHECK (size > 0),
  sha256 TEXT NOT NULL,
  scan_status TEXT NOT NULL CHECK (scan_status IN ('pending','clean','infected','error')),
  created_at TIMESTAMPTZ NOT NULL,
  deleted_at TIMESTAMPTZ,
  original_name TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chat_attachments_channel_message
  ON public.chat_attachments(channel_id,message_id,scan_status,deleted_at);
CREATE INDEX IF NOT EXISTS idx_chat_attachments_uploader
  ON public.chat_attachments(uploader_id,deleted_at,scan_status);
ALTER TABLE public.chat_attachment_quotas ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_attachments ENABLE ROW LEVEL SECURITY;

INSERT INTO public.schema_migrations (name, applied_at)
VALUES ('20261209120000_chat_attachments.sql', NOW())
ON CONFLICT (name) DO NOTHING;

COMMIT;
