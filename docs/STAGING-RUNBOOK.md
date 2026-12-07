# Custom Fields v2 Staging Runbook

## Prerequisites

- Use a **separate Supabase staging project or branch** with its own database URL and keys. Never put production keys in the staging environment or use them for this procedure.
- Take a database backup/snapshot immediately before migration and record the exact restore procedure, owner, and expected recovery time. Verify that the snapshot is available before proceeding.
- Use a shell with `psql` installed. Keep the staging connection string in an environment variable; do not paste it into logs, source control, or chat.

## Run the read-only preflight

Set `STAGING_DATABASE_URL` to the staging database connection string, then run:

```powershell
psql -X -v ON_ERROR_STOP=1 -d $env:STAGING_DATABASE_URL -f supabase/preflight/custom_fields_v2_preflight.sql
```

The script is SELECT-only. Stop if any check is not `OK`; investigate and resolve the reported conflicts, then rerun the preflight. Do not proceed until every check says `OK`.

## Apply the migrations

Apply migration 1 first, then migration 2. Stop on any error and use the rollback procedure below rather than continuing:

```powershell
psql -X -v ON_ERROR_STOP=1 -d $env:STAGING_DATABASE_URL -f supabase/migrations/20261207110000_custom_fields_v2.sql
psql -X -v ON_ERROR_STOP=1 -d $env:STAGING_DATABASE_URL -f supabase/migrations/20261207130000_employee_expiry_alerts.sql
```

Each file runs in a transaction. If a statement fails, that migration file rolls back as a unit.

## Post-checks

Confirm the expected columns exist:

```sql
SELECT table_name, column_name, is_nullable
FROM information_schema.columns
WHERE table_schema = 'public'
  AND (table_name, column_name) IN (
    ('field_defs','config'), ('field_defs','default_value'), ('field_defs','help_text'),
    ('field_defs','placeholder'), ('field_defs','section'), ('field_defs','visible_when'),
    ('field_defs','required_when'), ('field_defs','rules'), ('field_defs','formula'),
    ('field_defs','lookup'), ('field_defs','view_roles'), ('field_defs','edit_roles'),
    ('field_defs','archived'), ('field_defs','archived_at'), ('field_defs','created_by'),
    ('field_defs','updated_by'), ('field_defs','version'), ('field_defs','label_ur'),
    ('field_defs','help_text_ur'), ('field_defs','clear_when_hidden'),
    ('users','custom'), ('users','supervisor_id'), ('trades','description'),
    ('trades','color'), ('trades','merged_into'), ('record_types','title_field_key'),
    ('record_types','status_field_key'), ('record_types','config'),
    ('record_types','approval_chain'), ('record_types','archived'),
    ('records','title'), ('records','status'), ('records','search_text'),
    ('records','version'), ('records','deleted_at'),
    ('schema_migrations','id'), ('schema_migrations','name'), ('schema_migrations','applied_at'),
    ('employee_trades','id'), ('employee_trades','user_id'), ('employee_trades','trade_id'),
    ('employee_trades','level'), ('employee_trades','primary_flag'), ('employee_trades','created_at'),
    ('record_events','id'), ('record_events','record_id'), ('record_events','user_id'),
    ('record_events','type'), ('record_events','changes'), ('record_events','created_at'),
    ('record_links','id'), ('record_links','from_record_id'), ('record_links','to_record_id'),
    ('record_links','field_key'), ('record_links','created_at'),
    ('schema_versions','id'), ('schema_versions','scope'), ('schema_versions','department_id'),
    ('schema_versions','record_type_id'), ('schema_versions','snapshot'), ('schema_versions','changed_by'),
    ('schema_versions','created_at'), ('schema_versions','note'),
    ('rules','id'), ('rules','department_id'), ('rules','record_type_id'), ('rules','name'),
    ('rules','trigger'), ('rules','conditions'), ('rules','actions'), ('rules','active'),
    ('rules','last_run_at'), ('rules','created_by'), ('rules','updated_at'),
    ('rule_runs','id'), ('rule_runs','rule_id'), ('rule_runs','record_id'),
    ('rule_runs','run_key'), ('rule_runs','status'), ('rule_runs','detail'), ('rule_runs','created_at'),
    ('saved_views','id'), ('saved_views','department_id'), ('saved_views','record_type_id'),
    ('saved_views','owner_id'), ('saved_views','name'), ('saved_views','config'),
    ('saved_views','created_at'), ('saved_views','updated_at'),
    ('employee_expiry_alerts','employee_id'), ('employee_expiry_alerts','field_id'),
    ('employee_expiry_alerts','expiry_date'), ('employee_expiry_alerts','threshold_days'),
    ('employee_expiry_alerts','notified_at')
  )
ORDER BY table_name, column_name;
```

Confirm the indexes exist:

```sql
SELECT tablename, indexname, indexdef
FROM pg_indexes
WHERE schemaname = 'public'
  AND indexname IN (
    'idx_field_defs_identity', 'idx_field_defs_scope', 'idx_employee_trades_trade',
    'idx_record_events_record', 'idx_record_links_to', 'idx_schema_versions_scope',
    'idx_rules_schedule', 'idx_rule_runs_rule', 'idx_saved_views_owner',
    'idx_users_supervisor', 'idx_employee_expiry_field'
  )
ORDER BY indexname;
```

Confirm the primary keys, unique constraints, and check constraints:

```sql
SELECT c.conrelid::regclass AS table_name, c.conname, c.contype,
       pg_get_constraintdef(c.oid) AS definition
FROM pg_constraint AS c
WHERE c.conrelid IN (
  to_regclass('public.schema_migrations'), to_regclass('public.employee_trades'),
  to_regclass('public.record_links'), to_regclass('public.rule_runs'),
  to_regclass('public.employee_expiry_alerts')
)
  AND c.contype IN ('p', 'u', 'c')
ORDER BY table_name, c.conname;
```

Confirm the expiry-alert table, required columns, index, and row-level security:

```sql
SELECT to_regclass('public.employee_expiry_alerts') AS expiry_alert_table,
       (SELECT relrowsecurity FROM pg_class
        WHERE oid = to_regclass('public.employee_expiry_alerts')) AS rls_enabled,
       (SELECT count(*) FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'employee_expiry_alerts'
          AND column_name IN ('employee_id','field_id','expiry_date','threshold_days','notified_at'))
         AS expected_column_count,
       to_regclass('public.idx_employee_expiry_field') AS expiry_alert_index;
```

Review the query results against the expected definitions in both migration files. A missing object or unexpected definition is a stop condition; do not run application-level acceptance checks against an incorrectly migrated schema.

## Rollback

There is **no automatic down script** for these migrations. If rollback is needed, restore the pre-migration backup/snapshot using the restore procedure recorded before starting. Do not attempt an improvised reverse migration.

## After staging

After both migrations and the post-checks succeed, measure setup, list, search, and filter performance against staging and record those results separately from the local in-memory SQLite measurements in `docs/CUSTOM-FIELDS-REPORT.md`.

**Important:** the current `scripts/measure.js` is local-only: it clears `SUPABASE_*`, deletes `DATABASE_URL`, and forces `DB_BACKEND=sqlite` with `DB_FILE=:memory:`. Running it as-is cannot produce staging measurements. Before collecting staging numbers, provide a staging-capable benchmark path with explicit staging-only connection handling; do not label output from the current script as staging data.

## Manual checks

- Sign in as a user who can view the employee expiry field; confirm the employee record shows the correct “Expiring soon” or “Expired” badge and date.
- Sign in as a user who cannot view that field; confirm neither the badge nor expiry date is exposed.
- Confirm a department head can see the department “Expiring soon” list and a non-head user cannot.
- Apply the Tradesman Job Card preset in staging and verify the register fields and follow-up rule are present.
