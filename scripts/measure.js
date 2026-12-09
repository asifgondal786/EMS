'use strict';

require('../server/config');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

for (const key of Object.keys(process.env)) {
  if (key.startsWith('SUPABASE_')) process.env[key] = '';
}
delete process.env.DATABASE_URL;
process.env.DB_BACKEND = 'sqlite';
process.env.DB_FILE = ':memory:';
process.env.NODE_ENV = 'test';

const privateRoot = fs.mkdtempSync(path.join(os.tmpdir(), `ems-measure-${process.pid}-`));
process.env.PRIVATE_DOCUMENT_DIR = path.join(privateRoot, 'documents');
process.env.PRIVATE_MEDIA_DIR = path.join(privateRoot, 'media');
console.log('Measurement safety: Supabase variables cleared; database forced to SQLite :memory:; requests use loopback only.');

const samples = 5;
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

async function main() {
  let server;
  try {
    const { start } = require('../server');
    const { db, dialect } = require('../server/db');
    server = await start(0);
    const base = `http://127.0.0.1:${server.address().port}`;
    let token = '';

    async function request(method, route, body, allowFailure = false) {
      const response = await fetch(`${base}/api${route}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok && !allowFailure) {
        throw new Error(`${method} ${route} failed (${response.status}): ${data.error || ''}`);
      }
      return { status: response.status, data };
    }

    const login = await request('POST', '/auth/login', { username: 'tech.head', password: 'ecms123' });
    token = login.data.token;
    assert(token, 'Technical head login should return an access token');
    const departments = await request('GET', '/departments');
    const department = departments.data.find((item) => item.code === 'TECH');
    assert(department, 'The local demo seed should contain the Technical department');
    const users = await request('GET', `/users?dept=${department.id}`);
    const head = users.data.find((user) => user.username === 'tech.head');
    assert(head, 'The local demo seed should contain tech.head');

    const setupStarted = performance.now();
    const preset = await request('POST', '/register-presets/tradesman-job-card/apply', {
      department_id: department.id,
    });
    assert.equal(preset.status, 201);
    assert.equal(preset.data.field_count, 10);
    const registerTypes = await request('GET', `/record-types?dept=${department.id}`);
    const register = registerTypes.data.find((item) => item.id === preset.data.id);
    assert(register, 'Applied Tradesman Job Card register should be listed');
    const fields = register.fields;
    assert.equal(fields.find((field) => field.key === 'amount')?.formula, 'hours*rate');
    const delayField = fields.find((field) => field.key === 'reason_for_delay');
    assert.equal(delayField?.visible_when?.field, 'status');
    assert.equal(delayField?.visible_when?.op, 'eq');
    assert.equal(delayField?.visible_when?.value, 'Delayed');
    assert.equal(delayField?.required_when?.field, 'status');
    assert.equal(delayField?.required_when?.op, 'eq');
    assert.equal(delayField?.required_when?.value, 'Delayed');

    const rules = await request('GET', `/rules?dept=${department.id}`);
    const presetRule = rules.data.find((rule) => rule.record_type_id === register.id);
    assert(presetRule, 'Tradesman Job Card preset should create its follow-up rule');
    await request('PUT', `/rules/${presetRule.id}`, {
      name: 'Open status for 3 days',
      trigger: 'status_for',
      conditions: { status_field: 'status', status_value: 'Open', days: 3 },
      actions: [{ type: 'create_task', title: 'Follow up: {{job}}', assignee: 'supervisor' }],
    });
    const verifiedRules = await request('GET', `/rules?dept=${department.id}`);
    const configuredRule = verifiedRules.data.find((rule) => rule.id === presetRule.id);
    assert.equal(configuredRule?.trigger, 'status_for');
    assert.equal(configuredRule?.conditions?.status_value, 'Open');
    assert.equal(configuredRule?.conditions?.days, 3);
    const setupMs = performance.now() - setupStarted;

    const insertRecord = db.prepare(`INSERT INTO records
      (record_type_id,department_id,data,title,status,search_text,created_by,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`);
    const insertFts = dialect === 'sqlite'
      ? db.prepare('INSERT INTO records_fts (record_id,title,search_text) VALUES (?,?,?)')
      : null;
    const seedStarted = performance.now();
    const seedRecords = db.transaction(async () => {
      for (let index = 0; index < 5000; index++) {
        const title = `Measure marker ${index}`;
        const data = JSON.stringify({ job: title, status: 'Open', hours: 2, rate: 10, amount: 20 });
        const stamp = new Date(Date.now() - index * 1000).toISOString();
        const inserted = await insertRecord.run(
          register.id, department.id, data, title, 'Open', title, head.id, stamp, stamp,
        );
        if (insertFts) await insertFts.run(inserted.lastInsertRowid, title, title);
      }
    });
    await seedRecords();
    const seedMs = performance.now() - seedStarted;
    const seededCount = await db.prepare('SELECT COUNT(*) AS count FROM records WHERE record_type_id=? AND department_id=?')
      .get(register.id, department.id);
    assert.equal(seededCount.count, 5000, 'Exactly 5,000 benchmark records must be seeded');

    async function measure(label, route, verify) {
      const warmup = await request('GET', route);
      verify(warmup);
      const elapsed = [];
      for (let index = 0; index < samples; index++) {
        const started = performance.now();
        const result = await request('GET', route);
        elapsed.push(performance.now() - started);
        verify(result);
      }
      return { label, medianMs: Number(median(elapsed).toFixed(2)), samples, rows: warmup.data.rows.length, total: warmup.data.total };
    }

    const registerQuery = `/records?record_type=${register.id}`;
    const list = await measure('list', `${registerQuery}&page=20&page_size=100`, (result) => {
      assert.equal(result.status, 200);
      assert.equal(result.data.rows.length, 100, `Unexpected list response: ${JSON.stringify(result.data)}`);
      assert.equal(result.data.total, 5000);
    });
    const search = await measure('search', `${registerQuery}&q=${encodeURIComponent('Measure marker 4999')}&page_size=100`, (result) => {
      assert.equal(result.status, 200);
      assert.equal(result.data.rows.length, 1);
      assert.equal(result.data.total, 1);
    });
    const filter = await measure('filter', `${registerQuery}&filter%5Bstatus%5D=Open&page_size=100`, (result) => {
      assert.equal(result.status, 200);
      assert.equal(result.data.rows.length, 100);
      assert.equal(result.data.total, 5000);
    });

    const result = {
      environment: `Node ${process.version}; SQLite :memory:; local loopback HTTP`,
      seededRecords: 5000,
      requestSamples: samples,
      methodology: 'one warm-up request, then median of five sequential requests',
      timingsMs: {
        setup: Number(setupMs.toFixed(2)),
        seed: Number(seedMs.toFixed(2)),
        list: list.medianMs,
        search: search.medianMs,
        filter: filter.medianMs,
      },
      acceptance: {
        setupUnderFiveMinutes: setupMs < 5 * 60 * 1000,
        filterUnder500ms: filter.medianMs < 500,
      },
    };
    console.log(JSON.stringify(result, null, 2));
    if (!result.acceptance.setupUnderFiveMinutes || !result.acceptance.filterUnder500ms) {
      process.exitCode = 1;
    }
  } finally {
    try {
      if (server) {
        await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      }
    } finally {
      await fs.promises.rm(privateRoot, { recursive: true, force: true });
    }
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
