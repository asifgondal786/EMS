'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migrationName = '20261210120000_department_module_flags.sql';
const migrationPath = path.join(__dirname, '..', 'supabase', 'migrations', migrationName);

async function run(client) {
  await client.query(`INSERT INTO public.departments (code,name)
    VALUES ('SSR','SSR'),('VEH','Vehicular'),('ACC','Accounts')
    ON CONFLICT (code) DO NOTHING`);
  const migration = fs.readFileSync(migrationPath, 'utf8');
  await client.query(migration);

  const rows = await client.query('SELECT code, modules FROM public.departments WHERE code IN ($1,$2,$3)', ['SSR', 'VEH', 'ACC']);
  const byCode = new Map(rows.rows.map((row) => [row.code, row.modules === null ? null : JSON.parse(row.modules)]));
  assert.deepEqual(byCode.get('SSR'), { camera_wall: true, telephone_exchange: true });
  assert.deepEqual(byCode.get('VEH'), { fleet_gps: true });
  assert.equal(byCode.get('ACC'), null, 'Unrelated departments must remain unconfigured.');

  const rls = await client.query(`SELECT relrowsecurity FROM pg_class WHERE oid='public.departments'::regclass`);
  assert.equal(rls.rows[0].relrowsecurity, true, 'Department RLS must remain enabled.');
  const marker = await client.query('SELECT COUNT(*)::int AS count FROM public.schema_migrations WHERE name=$1', [migrationName]);
  assert.equal(marker.rows[0].count, 1, 'Migration marker must be present exactly once.');

  await client.query(`UPDATE public.departments SET modules='{"camera_wall":false,"telephone_exchange":true}' WHERE code='SSR'`);
  await client.query(migration);
  const preserved = await client.query('SELECT modules FROM public.departments WHERE code=$1', ['SSR']);
  assert.deepEqual(JSON.parse(preserved.rows[0].modules), { camera_wall: false, telephone_exchange: true },
    'Reapplying the migration must not overwrite existing module choices.');
}

module.exports = { run };
