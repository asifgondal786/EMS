'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migrationName = '20261216120000_biometric_attendance.sql';
const migrationPath = path.join(__dirname, '..', 'supabase', 'migrations', migrationName);

async function run(client) {
  const migration = fs.readFileSync(migrationPath, 'utf8');
  await client.query(migration);
  const state = await client.query(`
    SELECT
      (SELECT COUNT(*)::int FROM information_schema.columns
        WHERE table_schema='public' AND table_name='attendance'
          AND column_name IN ('clock_in_source','clock_out_source')) AS source_columns,
      (SELECT COUNT(*)::int FROM information_schema.tables
        WHERE table_schema='public'
          AND table_name IN ('biometric_devices','biometric_employee_mappings','biometric_event_receipts')) AS tables,
      (SELECT COUNT(*)::int FROM pg_indexes
        WHERE schemaname='public' AND indexname IN (
          'idx_biometric_devices_active',
          'idx_biometric_mapping_external_active',
          'idx_biometric_mapping_user_active'
        )) AS indexes,
      (SELECT COUNT(*)::int FROM pg_class
        WHERE relname IN ('biometric_devices','biometric_employee_mappings','biometric_event_receipts')
          AND relrowsecurity) AS rls_tables,
      (SELECT COUNT(*)::int FROM pg_policies
        WHERE schemaname='public'
          AND tablename IN ('biometric_devices','biometric_employee_mappings','biometric_event_receipts')) AS public_policies,
      (SELECT COUNT(*)::int FROM public.schema_migrations WHERE name=$1) AS marker
  `, [migrationName]);
  assert.deepEqual(state.rows[0], {
    source_columns: 2,
    tables: 3,
    indexes: 3,
    rls_tables: 3,
    public_policies: 0,
    marker: 1,
  });
  const attendanceRls = await client.query(`SELECT relrowsecurity FROM pg_class WHERE oid='public.attendance'::regclass`);
  assert.equal(attendanceRls.rows[0].relrowsecurity, true, 'Attendance RLS must remain enabled');

  await client.query(migration);
  const replay = await client.query(`
    SELECT COUNT(*)::int AS markers FROM public.schema_migrations WHERE name=$1
  `, [migrationName]);
  assert.equal(replay.rows[0].markers, 1, 'Reapplying the migration must remain idempotent');
}

module.exports = { run, migrationName };
