'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function run() {
  const root = path.resolve(__dirname, '..');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecms-shutdown-test-'));
  const env = {
    PATH: process.env.PATH || '',
    SystemRoot: process.env.SystemRoot || '',
    TEMP: tempDir,
    TMP: tempDir,
    HOME: tempDir,
    NODE_ENV: 'test',
    DB_BACKEND: 'sqlite',
    DB_FILE: path.join(tempDir, 'shutdown.db'),
    JWT_SECRET: 'shutdown-test-secret-value-not-a-credential',
    PRIVATE_DOCUMENT_DIR: path.join(tempDir, 'documents'),
    PRIVATE_MEDIA_DIR: path.join(tempDir, 'media'),
    ALLOW_LOCAL_CAMERA_PROBE: '0',
    TRUST_PROXY: 'off',
  };
  for (const name of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_URI_HOST', 'SUPABASE_URI_PORT',
    'SUPABASE_URI_DATABASE', 'SUPABASE_URI_USER', 'SUPABASE_DATABASE_PW', 'DATABASE_URL']) env[name] = '';

  const script = `
    const { start, installStandaloneShutdown } = require('./server');
    start(0).then((server) => {
      installStandaloneShutdown(server);
      process.emit('SIGTERM');
      process.emit('SIGINT');
    }).catch(() => { process.exitCode = 1; });
  `;
  try {
    const result = spawnSync(process.execPath, ['-e', script], {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, `shutdown child exited ${result.status}: ${result.stderr || ''}`);
    assert.match(result.stdout, /Received SIGTERM; shutting down\./);
    assert.doesNotMatch(result.stdout, /Received SIGINT; shutting down\./);
    assert.doesNotMatch(result.stderr, /Shutdown .* failed/);
    console.log('  PASS standalone graceful shutdown closes cleanly and ignores a duplicate signal.');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

module.exports = { run };
