BEGIN;

CREATE TABLE IF NOT EXISTS public.custom_field_files (
  id TEXT PRIMARY KEY,
  department_id BIGINT NOT NULL REFERENCES public.departments(id),
  field_id BIGINT NOT NULL REFERENCES public.field_defs(id),
  scope TEXT NOT NULL CHECK (scope IN ('task','record','employee')),
  entity_id BIGINT,
  storage_key TEXT NOT NULL UNIQUE,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg','image/png','image/webp','application/pdf')),
  byte_size BIGINT NOT NULL CHECK (byte_size > 0 AND byte_size < 3145728),
  sha256 TEXT NOT NULL,
  created_by BIGINT NOT NULL REFERENCES public.users(id),
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_custom_field_files_entity
  ON public.custom_field_files(scope,department_id,entity_id,field_id);
CREATE INDEX IF NOT EXISTS idx_custom_field_files_creator
  ON public.custom_field_files(created_by,created_at);
ALTER TABLE public.custom_field_files ENABLE ROW LEVEL SECURITY;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('ecms-field-files', 'ecms-field-files', FALSE, 3145727, ARRAY['image/jpeg','image/png','image/webp','application/pdf'])
ON CONFLICT (id) DO UPDATE SET
  name=EXCLUDED.name,
  public=FALSE,
  file_size_limit=EXCLUDED.file_size_limit,
  allowed_mime_types=EXCLUDED.allowed_mime_types;

INSERT INTO public.schema_migrations (name, applied_at)
VALUES ('20261214120000_custom_field_files.sql', NOW())
ON CONFLICT (name) DO NOTHING;

COMMIT;
