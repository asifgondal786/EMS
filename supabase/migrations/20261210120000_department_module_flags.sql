ALTER TABLE public.departments ADD COLUMN IF NOT EXISTS modules TEXT;
ALTER TABLE public.departments ENABLE ROW LEVEL SECURITY;

UPDATE public.departments
SET modules='{"camera_wall":true,"telephone_exchange":true}'
WHERE code='SSR' AND modules IS NULL;

UPDATE public.departments
SET modules='{"fleet_gps":true}'
WHERE code='VEH' AND modules IS NULL;

INSERT INTO public.schema_migrations (name, applied_at)
VALUES ('20261210120000_department_module_flags.sql', now())
ON CONFLICT (name) DO NOTHING;
