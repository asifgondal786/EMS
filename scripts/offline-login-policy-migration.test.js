'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migrationName = '20261215120000_offline_login_policy.sql';
const migrationPath = path.join(__dirname, '..', 'supabase', 'migrations', migrationName);

async function run(client) {
  const migration = fs.readFileSync(migrationPath, 'utf8');
  await client.query(migration);

  const schema = await client.query(`
    SELECT
      (SELECT COUNT(*)::int FROM information_schema.columns
        WHERE table_schema='public' AND table_name='offline_login_devices'
          AND column_name IN ('id','user_id','name','created_at','last_seen_at','revoked_at')) AS device_columns,
      (SELECT COUNT(*)::int FROM information_schema.columns
        WHERE table_schema='public' AND table_name='offline_login_policy'
          AND column_name IN ('id','enabled','max_age_days','updated_by','updated_at')) AS policy_columns,
      (SELECT COUNT(*)::int FROM information_schema.columns
        WHERE table_schema='public' AND table_name='auth_sessions' AND column_name='device_id') AS session_column,
      (SELECT COUNT(*)::int FROM pg_indexes
        WHERE schemaname='public' AND indexname IN (
          'idx_offline_login_devices_one_active',
          'idx_offline_login_devices_user_created',
          'idx_auth_sessions_device'
        )) AS indexes,
      (SELECT CASE WHEN relrowsecurity THEN 1 ELSE 0 END FROM pg_class
        WHERE oid='public.offline_login_devices'::regclass) AS device_rls,
      (SELECT CASE WHEN relrowsecurity THEN 1 ELSE 0 END FROM pg_class
        WHERE oid='public.offline_login_policy'::regclass) AS policy_rls,
      (SELECT CASE WHEN relrowsecurity THEN 1 ELSE 0 END FROM pg_class
        WHERE oid='public.auth_sessions'::regclass) AS session_rls,
      (SELECT COUNT(*)::int FROM pg_policies
        WHERE schemaname='public' AND tablename IN ('offline_login_devices','offline_login_policy')) AS public_policies,
      (SELECT enabled FROM public.offline_login_policy WHERE id=1) AS enabled,
      (SELECT max_age_days FROM public.offline_login_policy WHERE id=1) AS max_age_days
  `);
  const result = schema.rows[0];
  assert.equal(result.device_columns, 6);
  assert.equal(result.policy_columns, 5);
  assert.equal(result.session_column, 1);
  assert.equal(result.indexes, 3);
  assert.equal(result.device_rls, 1);
  assert.equal(result.policy_rls, 1);
  assert.equal(result.session_rls, 1);
  assert.equal(result.public_policies, 0, 'Offline PIN tables must remain server-only under RLS.');
  assert.equal(result.enabled, false, 'Offline PIN policy must default to disabled.');
  assert.equal(Number(result.max_age_days), 7, 'Offline PIN retention must default to seven days.');

  const user = await client.query(`INSERT INTO public.users
    (username,password_hash,full_name,role,created_at)
    VALUES ($1,'test-hash','Offline policy migration test','staff',NOW()) RETURNING id`,
  [`offline-policy-migration-${Date.now()}-${Math.random()}`]);
  const userId = user.rows[0].id;
  await client.query(`INSERT INTO public.offline_login_devices (id,user_id,name,created_at)
    VALUES ('offline-policy-test-device-one',$1,'Test device',NOW())`, [userId]);
  await assert.rejects(client.query(`INSERT INTO public.offline_login_devices (id,user_id,name,created_at)
    VALUES ('offline-policy-test-device-two',$1,'Second device',NOW())`, [userId]), { code: '23505' });
  await client.query(`UPDATE public.offline_login_devices SET revoked_at=NOW()
    WHERE id='offline-policy-test-device-one'`);
  await client.query(`INSERT INTO public.offline_login_devices (id,user_id,name,created_at)
    VALUES ('offline-policy-test-device-two',$1,'Replacement device',NOW())`, [userId]);

  const marker = await client.query(
    'SELECT COUNT(*)::int AS count FROM public.schema_migrations WHERE name=$1',
    [migrationName],
  );
  assert.equal(marker.rows[0].count, 1, 'Migration marker must be present exactly once.');

  await client.query('UPDATE public.offline_login_policy SET enabled=TRUE,max_age_days=3 WHERE id=1');
  await client.query(migration);
  const preserved = await client.query('SELECT enabled,max_age_days FROM public.offline_login_policy WHERE id=1');
  assert.equal(preserved.rows[0].enabled, true, 'Reapplying the migration must preserve configured policy.');
  assert.equal(Number(preserved.rows[0].max_age_days), 3);
}

module.exports = { run };
