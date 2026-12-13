BEGIN;

CREATE TABLE IF NOT EXISTS public.offline_login_devices (
  id TEXT PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
  created_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_offline_login_devices_one_active
  ON public.offline_login_devices(user_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_offline_login_devices_user_created
  ON public.offline_login_devices(user_id,created_at);
ALTER TABLE public.offline_login_devices ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.offline_login_policy (
  id SMALLINT PRIMARY KEY CHECK (id=1),
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  max_age_days SMALLINT NOT NULL DEFAULT 7 CHECK (max_age_days BETWEEN 1 AND 7),
  updated_by BIGINT REFERENCES public.users(id),
  updated_at TIMESTAMPTZ
);
INSERT INTO public.offline_login_policy (id,enabled,max_age_days)
VALUES (1,FALSE,7)
ON CONFLICT (id) DO NOTHING;
ALTER TABLE public.offline_login_policy ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.auth_sessions
  ADD COLUMN IF NOT EXISTS device_id TEXT REFERENCES public.offline_login_devices(id);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_device
  ON public.auth_sessions(device_id);

INSERT INTO public.schema_migrations (name, applied_at)
VALUES ('20261215120000_offline_login_policy.sql', NOW())
ON CONFLICT (name) DO NOTHING;

COMMIT;
