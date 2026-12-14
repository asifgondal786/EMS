const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { Client } = require('pg');

const root = path.join(__dirname, '..');
const databaseUrl = new URL(process.env.DATABASE_URL || '');
if (!['localhost', '127.0.0.1', '::1'].includes(databaseUrl.hostname)) {
  throw new Error('PostgreSQL smoke setup only accepts a loopback DATABASE_URL.');
}

function quoteIdentifier(identifier) {
  return `"${String(identifier).replace(/"/g, '""')}"`;
}

function splitSqlStatements(sql) {
  const statements = [];
  let statement = '';
  let quote = null;
  let lineComment = false;
  let blockComment = false;
  for (let index = 0; index < sql.length; index++) {
    const character = sql[index];
    const next = sql[index + 1];
    if (lineComment) {
      statement += character;
      if (character === '\n') lineComment = false;
    } else if (blockComment) {
      statement += character;
      if (character === '*' && next === '/') {
        statement += next;
        index++;
        blockComment = false;
      }
    } else if (quote) {
      statement += character;
      if (character === quote && next === quote) {
        statement += next;
        index++;
      } else if (character === quote) quote = null;
    } else if (character === '-' && next === '-') {
      statement += '--';
      index++;
      lineComment = true;
    } else if (character === '/' && next === '*') {
      statement += '/*';
      index++;
      blockComment = true;
    } else if (character === "'" || character === '"') {
      quote = character;
      statement += character;
    } else if (character === ';') {
      if (statement.replace(/--[^\r\n]*/g, '').trim()) statements.push(statement.trim());
      statement = '';
    } else {
      statement += character;
    }
  }
  if (statement.replace(/--[^\r\n]*/g, '').trim()) statements.push(statement.trim());
  return statements;
}

async function prepare() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ems-pg-smoke-seed-'));
  const seedFile = path.join(directory, 'seed.db');
  let sqlite;
  const client = new Client({ connectionString: databaseUrl.toString(), ssl: false });
  try {
    const seedCode = [
      "process.env.DB_BACKEND='sqlite';",
      `process.env.DB_FILE=${JSON.stringify(seedFile)};`,
      "const {db}=require('./server/db');",
      "require('./server/seed').run();",
      "setImmediate(()=>db.close());",
    ].join('');
    const seeded = spawnSync(process.execPath, ['-e', seedCode], {
      cwd: root,
      env: { ...process.env, DB_BACKEND: 'sqlite', DB_FILE: seedFile },
      encoding: 'utf8',
    });
    if (seeded.status !== 0) throw new Error(`Could not prepare SQLite seed fixture: ${seeded.stderr || seeded.stdout}`);

    sqlite = new Database(seedFile, { readonly: true });
    await client.connect();
    const existing = await client.query("SELECT COUNT(*)::int AS count FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'");
    assert.equal(existing.rows[0].count, 0, 'throwaway PostgreSQL database must be empty before setup');
    await client.query('CREATE SCHEMA storage');
    await client.query(`
      CREATE TABLE storage.buckets (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        public BOOLEAN NOT NULL DEFAULT FALSE,
        file_size_limit BIGINT,
        allowed_mime_types TEXT[]
      )
    `);
    const schema = fs.readFileSync(path.join(root, 'supabase', 'schema.sql'), 'utf8');
    for (const [index, statement] of splitSqlStatements(schema).entries()) {
      try { await client.query(statement); }
      catch (error) { throw new Error(`PostgreSQL schema statement ${index + 1} failed: ${statement.slice(0, 120)}: ${error.message}`); }
    }

    const sourceTables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
    const targetTables = await client.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY table_name");
    const targetNames = new Set(targetTables.rows.map((row) => row.table_name));
    await client.query("SET session_replication_role = 'replica'");
    for (const { name: table } of sourceTables) {
      if (!targetNames.has(table) || table === 'schema_migrations') continue;
      const sourceColumns = sqlite.pragma(`table_info(${quoteIdentifier(table)})`).map((column) => column.name);
      const targetColumns = await client.query(
        'SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 ORDER BY ordinal_position',
        ['public', table],
      );
      const targetSet = new Set(targetColumns.rows.map((column) => column.column_name));
      const columns = sourceColumns.filter((column) => targetSet.has(column));
      if (!columns.length) continue;
      const rows = sqlite.prepare(`SELECT ${columns.map(quoteIdentifier).join(',')} FROM ${quoteIdentifier(table)}`).all();
      for (const row of rows) {
        const values = columns.map((column) => row[column]);
        const placeholders = values.map((_, index) => `$${index + 1}`).join(',');
        const conflict = table === 'offline_login_policy'
          ? ' ON CONFLICT (id) DO UPDATE SET enabled=EXCLUDED.enabled,max_age_days=EXCLUDED.max_age_days,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at'
          : ['notification_settings', 'notification_templates'].includes(table)
            ? ' ON CONFLICT DO NOTHING'
          : '';
        await client.query(
          `INSERT INTO ${quoteIdentifier(table)} (${columns.map(quoteIdentifier).join(',')}) VALUES (${placeholders})${conflict}`,
          values,
        );
      }
    }

    const identityColumns = await client.query(
      "SELECT table_name,column_name FROM information_schema.columns WHERE table_schema='public' AND is_identity='YES'",
    );
    for (const { table_name: table, column_name: column } of identityColumns.rows) {
      const sequence = await client.query('SELECT pg_get_serial_sequence($1,$2) AS name', [`public.${quoteIdentifier(table)}`, column]);
      if (!sequence.rows[0].name) continue;
      const maximum = await client.query(`SELECT MAX(${quoteIdentifier(column)}) AS value FROM ${quoteIdentifier(table)}`);
      const value = maximum.rows[0].value;
      await client.query('SELECT setval($1::regclass,$2,$3)', [sequence.rows[0].name, value === null ? 1 : value, value !== null]);
    }
    await client.query("SET session_replication_role = 'origin'");
    console.log(`Prepared local PostgreSQL smoke fixture from the existing SQLite demo seed (${sourceTables.length} tables discovered).`);
  } finally {
    if (sqlite) sqlite.close();
    await client.end().catch(() => {});
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(seedFile + suffix, { force: true });
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

prepare().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
