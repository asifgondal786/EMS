'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const childScript = `
const { start } = require('./server');
const { db } = require('./server/db');
const realtime = require('./server/realtime');
(async () => {
  const startupLogs = [];
  const originalLog = console.log;
  console.log = (...args) => startupLogs.push(args.join(' '));
  let server;
  try {
    server = await start(0);
  } finally {
    console.log = originalLog;
  }
  try {
    const users = db.prepare('SELECT COUNT(*) AS count FROM users').get().count;
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/health');
    console.log(JSON.stringify({
      users,
      healthStatus: response.status,
      hsts: response.headers.get('strict-transport-security'),
      skipped: startupLogs.includes('demo seed skipped in production'),
    }));
  } finally {
    await realtime.close(server);
    await db.close();
  }
})().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
`;

function run() {
  const scenarios = [
    { name: 'production skips empty SQLite seed', nodeEnv: 'production', expectedUsers: 0, expectedSkip: true, expectedHsts: null },
    { name: 'Vercel skips empty SQLite seed and sets HSTS', vercel: '1', expectedUsers: 0, expectedSkip: true, expectedHsts: 'max-age=15552000; includeSubDomains' },
    { name: 'explicit opt-in seeds production SQLite', nodeEnv: 'production', allowSeed: '1', expectedUsers: 'positive', expectedSkip: false, expectedHsts: null },
    { name: 'local environment seeds SQLite', expectedUsers: 'positive', expectedSkip: false, expectedHsts: null },
  ];

  for (const scenario of scenarios) {
    const env = {
      ...process.env,
      DB_BACKEND: 'sqlite',
      DB_FILE: ':memory:',
      DATABASE_URL: '',
      NODE_ENV: scenario.nodeEnv || '',
      VERCEL: scenario.vercel || '',
      ALLOW_DEMO_SEED: scenario.allowSeed || '',
      JWT_SECRET: crypto.randomBytes(32).toString('hex'),
    };
    for (const key of Object.keys(env)) {
      if (key.startsWith('SUPABASE_')) env[key] = '';
    }

    const result = spawnSync(process.execPath, ['-e', childScript], {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 30000,
      maxBuffer: 1024 * 1024,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(`${scenario.name} failed in child process: ${result.stderr || `exit ${result.status}`}`);
    }

    const output = result.stdout.trim().split(/\r?\n/).pop();
    const outcome = JSON.parse(output);
    assert.equal(outcome.healthStatus, 200, `${scenario.name} should leave the server available`);
    assert.equal(outcome.hsts, scenario.expectedHsts, `${scenario.name} should return the expected HSTS header`);
    assert.equal(outcome.skipped, scenario.expectedSkip, `${scenario.name} should log the expected seed decision`);
    if (scenario.expectedUsers === 'positive') assert(outcome.users > 0, `${scenario.name} should create demo users`);
    else assert.equal(outcome.users, scenario.expectedUsers, `${scenario.name} should not create demo users`);
  }
}

module.exports = { run };
