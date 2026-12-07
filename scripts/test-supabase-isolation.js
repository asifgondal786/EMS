'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecms-supabase-isolation-'));
const attemptsFile = path.join(probeDir, 'attempts.txt');
const env = {
  ...process.env,
  ECMS_SUPABASE_GUARD_FILE: attemptsFile,
  SUPABASE_URL: 'https://guard.invalid',
  SUPABASE_SERVICE_ROLE_KEY: 'test-only-not-a-credential',
};

try {
  const result = spawnSync(process.execPath, [
    '-r', path.join(__dirname, 'supabase-network-guard.js'),
    path.join(__dirname, 'smoke-test.js'),
  ], {
    cwd: root,
    env,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Smoke suite exited with status ${result.status}`);
  if (!result.stdout.includes('Smoke-test safety: SUPABASE_* variables cleared')) {
    throw new Error('Smoke suite did not confirm that its Supabase environment was cleared.');
  }
  if (!result.stdout.includes('ALL TESTS PASSED')) throw new Error('Smoke suite did not report success.');
  if (fs.existsSync(attemptsFile)) {
    const attempts = fs.readFileSync(attemptsFile, 'utf8').trim();
    if (attempts) throw new Error(`Smoke suite attempted a network request to guard.invalid:\n${attempts}`);
  }
  console.log('  PASS Supabase isolation probe: SUPABASE_URL=https://guard.invalid; no network request attempted.');
} finally {
  fs.rmSync(probeDir, { recursive: true, force: true });
}
