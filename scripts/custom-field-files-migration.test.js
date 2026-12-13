'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migrationName = '20261214120000_custom_field_files.sql';
const migrationPath = path.join(__dirname, '..', 'supabase', 'migrations', migrationName);

async function run(client) {
  const migration = fs.readFileSync(migrationPath, 'utf8');
  await client.query(migration);

  const schema = await client.query(`
    SELECT
      (SELECT COUNT(*)::int FROM information_schema.columns
        WHERE table_schema='public' AND table_name='custom_field_files'
          AND column_name IN ('id','department_id','field_id','scope','entity_id','storage_key','original_name','mime_type','byte_size','sha256','created_by','created_at')) AS metadata_columns,
      (SELECT COUNT(*)::int FROM pg_indexes
        WHERE schemaname='public' AND indexname IN ('idx_custom_field_files_entity','idx_custom_field_files_creator')) AS indexes,
      (SELECT CASE WHEN relrowsecurity THEN 1 ELSE 0 END FROM pg_class
        WHERE oid='public.custom_field_files'::regclass) AS rls_enabled,
      (SELECT public FROM storage.buckets WHERE id='ecms-field-files') AS bucket_public,
      (SELECT file_size_limit FROM storage.buckets WHERE id='ecms-field-files') AS bucket_limit,
      (SELECT allowed_mime_types FROM storage.buckets WHERE id='ecms-field-files') AS allowed_mimes
  `);
  const result = schema.rows[0];
  assert.equal(result.metadata_columns, 12, 'Private file metadata must have all expected columns.');
  assert.equal(result.indexes, 2, 'Private file lookup indexes must exist.');
  assert.equal(result.rls_enabled, 1, 'Private field file metadata must have RLS enabled.');
  assert.equal(result.bucket_public, false, 'The field file bucket must remain private.');
  assert.equal(Number(result.bucket_limit), 3145727, 'Bucket must reject 3 MiB and larger files.');
  assert.deepEqual(result.allowed_mimes, ['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
  const marker = await client.query('SELECT COUNT(*)::int AS count FROM public.schema_migrations WHERE name=$1', [migrationName]);
  assert.equal(marker.rows[0].count, 1, 'Migration marker must be present exactly once.');

  await client.query(`UPDATE storage.buckets SET public=TRUE,file_size_limit=100,allowed_mime_types=ARRAY['text/plain'] WHERE id='ecms-field-files'`);
  await client.query(migration);
  const restored = await client.query('SELECT public,file_size_limit,allowed_mime_types FROM storage.buckets WHERE id=$1', ['ecms-field-files']);
  assert.equal(restored.rows[0].public, false, 'Reapplying the migration must restore a private bucket.');
  assert.equal(Number(restored.rows[0].file_size_limit), 3145727);
  assert.deepEqual(restored.rows[0].allowed_mime_types, ['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
}

module.exports = { run };
