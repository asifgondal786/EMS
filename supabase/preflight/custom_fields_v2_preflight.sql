-- Run against the staging database before migration 20261207110000_custom_fields_v2.sql:
-- psql -X -v ON_ERROR_STOP=1 -f supabase/preflight/custom_fields_v2_preflight.sql "$DATABASE_URL"
-- Every check must report OK before applying migration 1. This file executes SELECTs only.
\set ON_ERROR_STOP on

SELECT CASE WHEN to_regclass('public.field_defs') IS NULL THEN
  $q$SELECT 'field_defs_identity_duplicates',0::bigint,'OK'$q$
ELSE
  $q$SELECT 'field_defs_identity_duplicates',count(*)::bigint,
      CASE WHEN count(*)=0 THEN 'OK' ELSE count(*)::text END
    FROM (
      SELECT department_id,scope,COALESCE(record_type_id,0),key
      FROM public.field_defs
      GROUP BY department_id,scope,COALESCE(record_type_id,0),key
      HAVING count(*) > 1
    ) AS duplicates$q$
END
\gexec

SELECT CASE WHEN to_regclass('public.schema_migrations') IS NULL THEN
  $q$SELECT 'schema_migrations_name_duplicates',0::bigint,'OK'$q$
ELSE
  $q$SELECT 'schema_migrations_name_duplicates',count(*)::bigint,
      CASE WHEN count(*)=0 THEN 'OK' ELSE count(*)::text END
    FROM (SELECT name FROM public.schema_migrations GROUP BY name HAVING count(*) > 1) AS duplicates$q$
END
\gexec

SELECT CASE WHEN to_regclass('public.employee_trades') IS NULL THEN
  $q$SELECT 'employee_trades_user_trade_duplicates',0::bigint,'OK'$q$
ELSE
  $q$SELECT 'employee_trades_user_trade_duplicates',count(*)::bigint,
      CASE WHEN count(*)=0 THEN 'OK' ELSE count(*)::text END
    FROM (SELECT user_id,trade_id FROM public.employee_trades GROUP BY user_id,trade_id HAVING count(*) > 1) AS duplicates$q$
END
\gexec

SELECT CASE WHEN to_regclass('public.record_links') IS NULL THEN
  $q$SELECT 'record_links_identity_duplicates',0::bigint,'OK'$q$
ELSE
  $q$SELECT 'record_links_identity_duplicates',count(*)::bigint,
      CASE WHEN count(*)=0 THEN 'OK' ELSE count(*)::text END
    FROM (
      SELECT from_record_id,to_record_id,field_key
      FROM public.record_links
      GROUP BY from_record_id,to_record_id,field_key
      HAVING count(*) > 1
    ) AS duplicates$q$
END
\gexec

SELECT CASE WHEN to_regclass('public.rule_runs') IS NULL THEN
  $q$SELECT 'rule_runs_identity_duplicates',0::bigint,'OK'$q$
ELSE
  $q$SELECT 'rule_runs_identity_duplicates',count(*)::bigint,
      CASE WHEN count(*)=0 THEN 'OK' ELSE count(*)::text END
    FROM (SELECT rule_id,run_key FROM public.rule_runs GROUP BY rule_id,run_key HAVING count(*) > 1) AS duplicates$q$
END
\gexec

SELECT CASE WHEN to_regclass('public.employee_expiry_alerts') IS NULL THEN
  $q$SELECT 'employee_expiry_alerts_primary_key_duplicates',0::bigint,'OK'$q$
ELSE
  $q$SELECT 'employee_expiry_alerts_primary_key_duplicates',count(*)::bigint,
      CASE WHEN count(*)=0 THEN 'OK' ELSE count(*)::text END
    FROM (
      SELECT employee_id,field_id,expiry_date,threshold_days
      FROM public.employee_expiry_alerts
      GROUP BY employee_id,field_id,expiry_date,threshold_days
      HAVING count(*) > 1
    ) AS duplicates$q$
END
\gexec

SELECT CASE WHEN to_regclass('public.employee_trades') IS NULL THEN
  $q$SELECT 'employee_trades_level_check_violations',0::bigint,'OK'$q$
ELSE
  $q$SELECT 'employee_trades_level_check_violations',count(*)::bigint,
      CASE WHEN count(*)=0 THEN 'OK' ELSE count(*)::text END
    FROM public.employee_trades
    WHERE level IS NULL OR level NOT IN ('apprentice','skilled','master')$q$
END
\gexec

SELECT CASE WHEN to_regclass('public.employee_expiry_alerts') IS NULL THEN
  $q$SELECT 'employee_expiry_alerts_threshold_check_violations',0::bigint,'OK'$q$
ELSE
  $q$SELECT 'employee_expiry_alerts_threshold_check_violations',count(*)::bigint,
      CASE WHEN count(*)=0 THEN 'OK' ELSE count(*)::text END
    FROM public.employee_expiry_alerts WHERE threshold_days < 0$q$
END
\gexec

SELECT CASE WHEN to_regclass('public.schema_migrations') IS NULL THEN
  $q$SELECT 'schema_migrations_applied_at_nulls',0::bigint,'OK'$q$
ELSE
  $q$SELECT 'schema_migrations_applied_at_nulls',count(*)::bigint,
      CASE WHEN count(*)=0 THEN 'OK' ELSE count(*)::text END
    FROM public.schema_migrations WHERE applied_at IS NULL$q$
END
\gexec

SELECT CASE WHEN to_regclass('public.employee_trades') IS NULL THEN
  $q$SELECT 'employee_trades_created_at_nulls',0::bigint,'OK'$q$
ELSE
  $q$SELECT 'employee_trades_created_at_nulls',count(*)::bigint,
      CASE WHEN count(*)=0 THEN 'OK' ELSE count(*)::text END
    FROM public.employee_trades WHERE created_at IS NULL$q$
END
\gexec

SELECT CASE WHEN to_regclass('public.record_events') IS NULL THEN
  $q$SELECT 'record_events_not_null_without_default_nulls',0::bigint,'OK'$q$
ELSE
  $q$SELECT 'record_events_not_null_without_default_nulls',count(*)::bigint,
      CASE WHEN count(*)=0 THEN 'OK' ELSE count(*)::text END
    FROM public.record_events
    WHERE record_id IS NULL OR type IS NULL OR changes IS NULL OR created_at IS NULL$q$
END
\gexec

SELECT CASE WHEN to_regclass('public.record_links') IS NULL THEN
  $q$SELECT 'record_links_not_null_without_default_nulls',0::bigint,'OK'$q$
ELSE
  $q$SELECT 'record_links_not_null_without_default_nulls',count(*)::bigint,
      CASE WHEN count(*)=0 THEN 'OK' ELSE count(*)::text END
    FROM public.record_links
    WHERE from_record_id IS NULL OR to_record_id IS NULL OR field_key IS NULL OR created_at IS NULL$q$
END
\gexec

SELECT CASE WHEN to_regclass('public.schema_versions') IS NULL THEN
  $q$SELECT 'schema_versions_not_null_without_default_nulls',0::bigint,'OK'$q$
ELSE
  $q$SELECT 'schema_versions_not_null_without_default_nulls',count(*)::bigint,
      CASE WHEN count(*)=0 THEN 'OK' ELSE count(*)::text END
    FROM public.schema_versions
    WHERE scope IS NULL OR department_id IS NULL OR snapshot IS NULL OR created_at IS NULL$q$
END
\gexec

SELECT CASE WHEN to_regclass('public.rules') IS NULL THEN
  $q$SELECT 'rules_not_null_without_default_nulls',0::bigint,'OK'$q$
ELSE
  $q$SELECT 'rules_not_null_without_default_nulls',count(*)::bigint,
      CASE WHEN count(*)=0 THEN 'OK' ELSE count(*)::text END
    FROM public.rules
    WHERE department_id IS NULL OR name IS NULL OR trigger IS NULL OR updated_at IS NULL$q$
END
\gexec

SELECT CASE WHEN to_regclass('public.rule_runs') IS NULL THEN
  $q$SELECT 'rule_runs_not_null_without_default_nulls',0::bigint,'OK'$q$
ELSE
  $q$SELECT 'rule_runs_not_null_without_default_nulls',count(*)::bigint,
      CASE WHEN count(*)=0 THEN 'OK' ELSE count(*)::text END
    FROM public.rule_runs
    WHERE rule_id IS NULL OR run_key IS NULL OR status IS NULL OR created_at IS NULL$q$
END
\gexec

SELECT CASE WHEN to_regclass('public.saved_views') IS NULL THEN
  $q$SELECT 'saved_views_not_null_without_default_nulls',0::bigint,'OK'$q$
ELSE
  $q$SELECT 'saved_views_not_null_without_default_nulls',count(*)::bigint,
      CASE WHEN count(*)=0 THEN 'OK' ELSE count(*)::text END
    FROM public.saved_views
    WHERE department_id IS NULL OR record_type_id IS NULL OR name IS NULL OR config IS NULL
      OR created_at IS NULL OR updated_at IS NULL$q$
END
\gexec

SELECT CASE WHEN to_regclass('public.employee_expiry_alerts') IS NULL THEN
  $q$SELECT 'employee_expiry_alerts_not_null_without_default_nulls',0::bigint,'OK'$q$
ELSE
  $q$SELECT 'employee_expiry_alerts_not_null_without_default_nulls',count(*)::bigint,
      CASE WHEN count(*)=0 THEN 'OK' ELSE count(*)::text END
    FROM public.employee_expiry_alerts
    WHERE employee_id IS NULL OR field_id IS NULL OR expiry_date IS NULL
      OR threshold_days IS NULL OR notified_at IS NULL$q$
END
\gexec
