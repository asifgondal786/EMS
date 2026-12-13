'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migrationName = '20261213160000_voice_note_storage.sql';
const migrationPath = path.join(__dirname, '..', 'supabase', 'migrations', migrationName);

async function run(client) {
  const migration = fs.readFileSync(migrationPath, 'utf8');
  const rlsBefore = await client.query(`SELECT relrowsecurity FROM pg_class WHERE oid='public.messages'::regclass`);
  await client.query(migration);

  const result = await client.query(`
    SELECT
      (SELECT COUNT(*)::int FROM information_schema.columns
        WHERE table_schema='public' AND table_name='messages' AND column_name='voice_storage_key') AS key_column,
      (SELECT public FROM storage.buckets WHERE id='ecms-chat-voice') AS is_public,
      (SELECT file_size_limit FROM storage.buckets WHERE id='ecms-chat-voice') AS size_limit,
      (SELECT allowed_mime_types FROM storage.buckets WHERE id='ecms-chat-voice') AS mime_types,
      (SELECT COUNT(*)::int FROM public.schema_migrations WHERE name=$1) AS marker
  `, [migrationName]);
  assert.equal(result.rows[0].key_column, 1, 'Existing messages table must gain the nullable storage key.');
  assert.equal(result.rows[0].is_public, false, 'Voice bucket must remain private.');
  assert.equal(Number(result.rows[0].size_limit), 2 * 1024 * 1024);
  assert.deepEqual(result.rows[0].mime_types, ['audio/webm', 'audio/mp4']);
  assert.equal(result.rows[0].marker, 1, 'Migration marker must be present exactly once.');

  const rlsAfter = await client.query(`SELECT relrowsecurity FROM pg_class WHERE oid='public.messages'::regclass`);
  assert.equal(rlsAfter.rows[0].relrowsecurity, rlsBefore.rows[0].relrowsecurity,
    'Voice storage migration must preserve the messages RLS setting.');
  await client.query(migration);
  const markerAfterReplay = await client.query('SELECT COUNT(*)::int AS count FROM public.schema_migrations WHERE name=$1', [migrationName]);
  assert.equal(markerAfterReplay.rows[0].count, 1, 'Reapplying the migration must remain idempotent.');
}

module.exports = { run };
