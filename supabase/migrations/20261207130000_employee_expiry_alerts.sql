BEGIN;

ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS supervisor_id BIGINT REFERENCES public.users(id);
CREATE INDEX IF NOT EXISTS idx_users_supervisor ON public.users(supervisor_id);

CREATE TABLE IF NOT EXISTS public.employee_expiry_alerts (
  employee_id BIGINT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  field_id BIGINT NOT NULL REFERENCES public.field_defs(id) ON DELETE CASCADE,
  expiry_date DATE NOT NULL,
  threshold_days INTEGER NOT NULL CHECK (threshold_days >= 0),
  notified_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (employee_id,field_id,expiry_date,threshold_days)
);
CREATE INDEX IF NOT EXISTS idx_employee_expiry_field ON public.employee_expiry_alerts(field_id,expiry_date);
ALTER TABLE public.employee_expiry_alerts ENABLE ROW LEVEL SECURITY;

COMMIT;
