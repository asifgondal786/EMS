'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Client } = require('pg');
const { run: verifyDepartmentModulesMigration } = require('./department-modules-migration.test');
const { run: verifyOfflineLoginPolicyMigration } = require('./offline-login-policy-migration.test');

const root = path.resolve(__dirname, '..');

function findPostgresBin() {
  const executable = process.platform === 'win32' ? 'initdb.exe' : 'initdb';
  const candidates = [];
  if (process.env.ECMS_PG_BIN_DIR) candidates.push(process.env.ECMS_PG_BIN_DIR);
  for (const entry of (process.env.PATH || '').split(path.delimiter)) candidates.push(entry);
  for (const programFiles of [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)']].filter(Boolean)) {
    const installRoot = path.join(programFiles, 'PostgreSQL');
    if (!fs.existsSync(installRoot)) continue;
    const versions = fs.readdirSync(installRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\d+(?:\.\d+)?$/.test(entry.name))
      .map((entry) => entry.name)
      .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }));
    for (const version of versions) candidates.push(path.join(installRoot, version, 'bin'));
  }
  const directory = candidates.find((candidate) => fs.existsSync(path.join(candidate, executable))
    && fs.existsSync(path.join(candidate, process.platform === 'win32' ? 'pg_ctl.exe' : 'pg_ctl')));
  if (!directory) throw new Error('PostgreSQL initdb and pg_ctl were not found. Set ECMS_PG_BIN_DIR to the local PostgreSQL bin directory.');
  return {
    initdb: path.join(directory, executable),
    pgCtl: path.join(directory, process.platform === 'win32' ? 'pg_ctl.exe' : 'pg_ctl'),
  };
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    timeout: options.timeout || 120000,
    stdio: options.silent ? 'ignore' : 'pipe',
    env: options.env,
    windowsHide: true,
  });
  if (options.output !== false) {
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
  }
  if (result.error) throw result.error;
  if (!options.allowFailure && result.status !== 0) {
    throw new Error(`${path.basename(command)} ${args.join(' ')} failed with status ${result.status}`);
  }
  return result;
}

async function findLoopbackPort() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const port = crypto.randomInt(56000, 65001);
    const available = await new Promise((resolve) => {
      const server = net.createServer();
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
    });
    if (available) return port;
  }
  throw new Error('Could not reserve an available loopback port between 56000 and 65000.');
}

function postgresProcessesFor(dataDir) {
  if (process.platform === 'win32') {
    const escaped = dataDir.replace(/'/g, "''");
    const command = `$dir='${escaped}'; Get-CimInstance Win32_Process -Filter "Name = 'postgres.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($dir, [StringComparison]::OrdinalIgnoreCase) -ge 0 } | ForEach-Object { $_.ProcessId }`;
    const result = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { output: false, allowFailure: true });
    if (result.status !== 0) throw new Error(`Could not inspect postgres.exe processes: ${result.stderr || result.stdout}`);
    return (result.stdout || '').split(/\s+/).map(Number).filter((pid) => Number.isInteger(pid) && pid > 0);
  }
  const result = run('ps', ['-eo', 'pid=,args='], { output: false });
  return result.stdout.split(/\r?\n/).flatMap((line) => {
    if (!line.includes(dataDir) || !/\bpostgres(?:\.exe)?(?:\s|$)/i.test(line)) return [];
    const pid = Number(line.trim().split(/\s+/, 1)[0]);
    return Number.isInteger(pid) && pid > 0 ? [pid] : [];
  });
}

async function stopCluster(pgCtl, dataDir) {
  if (!fs.existsSync(dataDir)) return;
  const status = run(pgCtl, ['status', '-D', dataDir], { output: false, allowFailure: true });
  if (status.status === 0) {
    const stop = run(pgCtl, ['stop', '-D', dataDir, '-m', 'fast', '-w', '-t', '60'], { allowFailure: true });
    if (stop.status !== 0) run(pgCtl, ['stop', '-D', dataDir, '-m', 'immediate', '-w', '-t', '30'], { allowFailure: true });
  }
  let leftovers = postgresProcessesFor(dataDir);
  for (const pid of leftovers) {
    try { process.kill(pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  if (leftovers.length) await new Promise((resolve) => setTimeout(resolve, 1000));
  leftovers = postgresProcessesFor(dataDir);
  if (leftovers.length) throw new Error(`PostgreSQL process(es) from this run remain: ${leftovers.join(', ')}`);
}

async function testDepartmentModulesMigration(port) {
  const admin = new Client({ connectionString: `postgresql://postgres@127.0.0.1:${port}/postgres` });
  const database = 'ecms_department_modules_migration';
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${database}`);
  } finally {
    await admin.end();
  }
  const client = new Client({ connectionString: `postgresql://postgres@127.0.0.1:${port}/${database}` });
  const cleanup = new Client({ connectionString: `postgresql://postgres@127.0.0.1:${port}/postgres` });
  try {
    await client.connect();
    await client.query(`
      CREATE TABLE public.departments (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        code TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL
      );
      ALTER TABLE public.departments ENABLE ROW LEVEL SECURITY;
      CREATE TABLE public.schema_migrations (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await verifyDepartmentModulesMigration(client);
    console.log('  PASS department module migration upgrades a legacy PostgreSQL schema, backfills defaults, preserves RLS, and is idempotent');
  } finally {
    await client.end();
    await cleanup.connect();
    await cleanup.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await cleanup.end();
  }
}

async function testVoiceNoteStorageMigration(port) {
  const admin = new Client({ connectionString: `postgresql://postgres@127.0.0.1:${port}/postgres` });
  const database = 'ecms_voice_note_storage_migration';
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${database}`);
  } finally {
    await admin.end();
  }

  const client = new Client({ connectionString: `postgresql://postgres@127.0.0.1:${port}/${database}` });
  const cleanup = new Client({ connectionString: `postgresql://postgres@127.0.0.1:${port}/postgres` });
  try {
    await client.connect();
    await client.query(`
      CREATE TABLE public.messages (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        channel_id BIGINT NOT NULL,
        user_id BIGINT NOT NULL,
        body TEXT NOT NULL
      );
      ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;
      CREATE TABLE public.schema_migrations (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE SCHEMA storage;
      CREATE TABLE storage.buckets (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        public BOOLEAN NOT NULL DEFAULT FALSE,
        file_size_limit BIGINT,
        allowed_mime_types TEXT[]
      );
    `);
    await require('./voice-note-storage-migration.test').run(client);
    console.log('  PASS voice storage migration upgrades a legacy messages table, keeps the bucket private, preserves RLS, and is idempotent');
  } finally {
    await client.end();
    await cleanup.connect();
    await cleanup.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await cleanup.end();
  }
}

async function testCustomFieldFilesMigration(port) {
  const admin = new Client({ connectionString: `postgresql://postgres@127.0.0.1:${port}/postgres` });
  const database = 'ecms_custom_field_files_migration';
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${database}`);
  } finally {
    await admin.end();
  }
  const client = new Client({ connectionString: `postgresql://postgres@127.0.0.1:${port}/${database}` });
  const cleanup = new Client({ connectionString: `postgresql://postgres@127.0.0.1:${port}/postgres` });
  try {
    await client.connect();
    await client.query(`
      CREATE TABLE public.departments (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        code TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL
      );
      CREATE TABLE public.users (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY
      );
      CREATE TABLE public.field_defs (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY
      );
      CREATE TABLE public.schema_migrations (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE SCHEMA storage;
      CREATE TABLE storage.buckets (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        public BOOLEAN NOT NULL DEFAULT FALSE,
        file_size_limit BIGINT,
        allowed_mime_types TEXT[]
      );
    `);
    await require('./custom-field-files-migration.test').run(client);
    console.log('  PASS custom field file migration upgrades a legacy schema, keeps the bucket private, enables RLS, and is idempotent');
  } finally {
    await client.end();
    await cleanup.connect();
    await cleanup.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await cleanup.end();
  }
}

async function testOfflineLoginPolicyMigration(port) {
  const admin = new Client({ connectionString: `postgresql://postgres@127.0.0.1:${port}/postgres` });
  const database = 'ecms_offline_login_policy_migration';
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${database}`);
  } finally {
    await admin.end();
  }
  const client = new Client({ connectionString: `postgresql://postgres@127.0.0.1:${port}/${database}` });
  const cleanup = new Client({ connectionString: `postgresql://postgres@127.0.0.1:${port}/postgres` });
  try {
    await client.connect();
    await client.query(`
      CREATE TABLE public.users (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        username TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        full_name TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE public.auth_sessions (
        id TEXT PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES public.users(id),
        refresh_hash TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        revoked_at TIMESTAMPTZ
      );
      ALTER TABLE public.auth_sessions ENABLE ROW LEVEL SECURITY;
      CREATE TABLE public.schema_migrations (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await verifyOfflineLoginPolicyMigration(client);
    console.log('  PASS offline PIN policy migration upgrades legacy sessions, defaults off, enforces one active device, preserves RLS, and is idempotent');
  } finally {
    await client.end();
    await cleanup.connect();
    await cleanup.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await cleanup.end();
  }
}

async function testBiometricAttendanceMigration(port) {
  const admin = new Client({ connectionString: `postgresql://postgres@127.0.0.1:${port}/postgres` });
  const database = 'ecms_biometric_attendance_migration';
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${database}`);
  } finally {
    await admin.end();
  }
  const client = new Client({ connectionString: `postgresql://postgres@127.0.0.1:${port}/${database}` });
  const cleanup = new Client({ connectionString: `postgresql://postgres@127.0.0.1:${port}/postgres` });
  try {
    await client.connect();
    await client.query(`
      CREATE TABLE public.users (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        username TEXT NOT NULL,
        full_name TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE public.departments (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        name TEXT NOT NULL
      );
      CREATE TABLE public.attendance (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES public.users(id),
        department_id BIGINT NOT NULL REFERENCES public.departments(id),
        attendance_date DATE NOT NULL,
        clock_in_at TIMESTAMPTZ NOT NULL,
        clock_in_by BIGINT NOT NULL REFERENCES public.users(id),
        clock_out_at TIMESTAMPTZ,
        clock_out_by BIGINT REFERENCES public.users(id),
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        UNIQUE(user_id,attendance_date),
        CHECK (clock_out_at IS NULL OR (clock_out_by IS NOT NULL AND clock_out_at >= clock_in_at))
      );
      ALTER TABLE public.attendance ENABLE ROW LEVEL SECURITY;
      CREATE TABLE public.schema_migrations (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await require('./biometric-attendance-migration.test').run(client);
    console.log('  PASS biometric attendance migration adds default-manual sources, hashes-only device credentials, RLS and idempotency');
  } finally {
    await client.end();
    await cleanup.connect();
    await cleanup.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await cleanup.end();
  }
}

async function testNotificationMigration(port) {
  const admin = new Client({ connectionString: `postgresql://postgres@127.0.0.1:${port}/postgres` });
  const database = 'ecms_notification_migration';
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${database}`);
  } finally {
    await admin.end();
  }
  const client = new Client({ connectionString: `postgresql://postgres@127.0.0.1:${port}/${database}` });
  const cleanup = new Client({ connectionString: `postgresql://postgres@127.0.0.1:${port}/postgres` });
  try {
    await client.connect();
    await client.query(`
      CREATE TABLE public.users (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY
      );
      CREATE TABLE public.schema_migrations (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await require('./notification-migration.test').run(client);
    console.log('  PASS notification migration: default-off, RLS without public policies, bilingual seeds and idempotency');
  } finally {
    await client.end();
    await cleanup.connect();
    await cleanup.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await cleanup.end();
  }
}

(async () => {
  const binaries = findPostgresBin();
  const port = await findLoopbackPort();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ecms-pg-smoke-'));
  const dataDir = path.join(tempRoot, 'data');
  let clusterRemoved = false;
  try {
    console.log(`Starting throwaway PostgreSQL on 127.0.0.1:${port}.`);
    run(binaries.initdb, ['-D', dataDir, '-U', 'postgres', '-A', 'trust', '--encoding=UTF8']);
    const socketDirectory = process.platform === 'win32' ? '' : ` -k ${tempRoot}`;
    run(binaries.pgCtl, ['start', '-D', dataDir, '-l', path.join(tempRoot, 'postgres.log'), '-o', `-h 127.0.0.1 -p ${port}${socketDirectory}`, '-w', '-t', '90'], { silent: true });

    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith('SUPABASE_')) env[key] = '';
    env.DB_BACKEND = 'pg';
    env.DB_FILE = '';
    env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${port}/postgres`;
    env.ECMS_PG_SMOKE_LOCAL = '1';
    const suite = run(process.execPath, [path.join(__dirname, 'test-supabase-isolation.js')], {
      output: false,
      allowFailure: true,
      env,
    });
    if (suite.stdout) process.stdout.write(suite.stdout);
    if (suite.stderr) process.stderr.write(suite.stderr);
    if (suite.status !== 0) throw new Error(`PostgreSQL smoke suite failed with status ${suite.status}`);
    await testDepartmentModulesMigration(port);
    await testVoiceNoteStorageMigration(port);
    await testCustomFieldFilesMigration(port);
    await testOfflineLoginPolicyMigration(port);
    await testBiometricAttendanceMigration(port);
    await testNotificationMigration(port);
  } finally {
    try {
      await stopCluster(binaries.pgCtl, dataDir);
    } finally {
      if (postgresProcessesFor(dataDir).length === 0) {
        fs.rmSync(tempRoot, { recursive: true, force: true });
        clusterRemoved = true;
      }
    }
    if (!clusterRemoved) throw new Error(`Throwaway PostgreSQL data retained because a process is still using ${dataDir}`);
    console.log('Stopped throwaway PostgreSQL; verified no postgres.exe from this run remains; removed temporary cluster.');
  }
})().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
