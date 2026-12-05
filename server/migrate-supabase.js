// Apply the initial schema to the configured, empty Supabase project.
require('./config');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { poolOptions } = require('./pg-config');

async function migrate() {
  const options = poolOptions(1);
  if (!options) throw new Error('Set DATABASE_URL or the Supabase PostgreSQL connection fields in .env.');
  const pool = new Pool(options);
  try {
    const existing = await pool.query("SELECT COUNT(*)::int AS count FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'");
    const count = existing.rows[0].count;
    if (count > 0) throw new Error(`Refusing to apply initial schema: public schema already has ${count} tables.`);
    const schema = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'schema.sql'), 'utf8');
    await pool.query(schema);
    const result = await pool.query("SELECT COUNT(*)::int AS count FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'");
    console.log(`Supabase schema created (${result.rows[0].count} tables).`);
  } finally {
    await pool.end();
  }
}

migrate().catch((error) => {
  console.error(`Supabase schema migration failed: ${error.message}`);
  process.exitCode = 1;
});
