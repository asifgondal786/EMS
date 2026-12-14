'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migrationName = '20261217120000_notifications.sql';
const migrationPath = path.join(__dirname, '..', 'supabase', 'migrations', migrationName);

async function run(client) {
  const migration = fs.readFileSync(migrationPath, 'utf8');
  await client.query(migration);
  await client.query(migration);

  const result = await client.query(`
    SELECT
      (SELECT COUNT(*)::int FROM information_schema.tables
        WHERE table_schema='public' AND table_name IN (
          'notification_settings','notification_templates','notification_consents',
          'notification_outbox','notification_rate_limits')) AS tables,
      (SELECT COUNT(*)::int FROM pg_class
        WHERE relnamespace='public'::regnamespace AND relname IN (
          'notification_settings','notification_templates','notification_consents',
          'notification_outbox','notification_rate_limits') AND relrowsecurity) AS rls_tables,
      (SELECT COUNT(*)::int FROM pg_policies
        WHERE schemaname='public' AND tablename IN (
          'notification_settings','notification_templates','notification_consents',
          'notification_outbox','notification_rate_limits')) AS public_policies,
      (SELECT enabled FROM public.notification_settings WHERE id=1) AS enabled,
      (SELECT COUNT(*)::int FROM public.notification_templates
        WHERE template_key='test_notice') AS templates,
      (SELECT COUNT(*)::int FROM public.schema_migrations WHERE name=$1) AS migration_marker
  `, [migrationName]);
  assert.deepEqual(result.rows[0], {
    tables: 5,
    rls_tables: 5,
    public_policies: 0,
    enabled: 0,
    templates: 2,
    migration_marker: 1,
  });
}

module.exports = { run };
