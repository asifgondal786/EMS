BEGIN;

ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS client_id TEXT,
  ADD COLUMN IF NOT EXISTS client_created_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client_identity
  ON public.messages(channel_id,user_id,client_id)
  WHERE client_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.channel_read_cursors (
  user_id BIGINT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  channel_id BIGINT NOT NULL REFERENCES public.channels(id) ON DELETE CASCADE,
  last_read_message_id BIGINT NOT NULL REFERENCES public.messages(id),
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (user_id,channel_id)
);
ALTER TABLE public.channel_read_cursors ENABLE ROW LEVEL SECURITY;

INSERT INTO public.schema_migrations (name, applied_at)
VALUES ('20261208162500_offline_chat_sync.sql', NOW())
ON CONFLICT (name) DO NOTHING;

COMMIT;
