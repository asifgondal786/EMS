BEGIN;

ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS voice_storage_key TEXT;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('ecms-chat-voice', 'ecms-chat-voice', FALSE, 2097152, ARRAY['audio/webm','audio/mp4'])
ON CONFLICT (id) DO UPDATE SET
  name=EXCLUDED.name,
  public=FALSE,
  file_size_limit=EXCLUDED.file_size_limit,
  allowed_mime_types=EXCLUDED.allowed_mime_types;

INSERT INTO public.schema_migrations (name, applied_at)
VALUES ('20261213160000_voice_note_storage.sql', NOW())
ON CONFLICT (name) DO NOTHING;

COMMIT;
