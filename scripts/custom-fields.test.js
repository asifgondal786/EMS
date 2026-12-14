const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const formula = require('../server/formula');
const { validate, conditionsMatch } = require('../server/custom');
const { run: runMigrations } = require('../server/migrate');
const formConditions = require('../public/field-conditions');

function testFileBackedMigrationBackup() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ecms-migration-'));
  const file = path.join(directory, 'legacy.db');
  const db = new Database(file);
  try {
    db.exec(`
      CREATE TABLE departments (id INTEGER PRIMARY KEY, code TEXT);
      CREATE TABLE users (id INTEGER PRIMARY KEY, trade_id INTEGER, created_at TEXT);
      CREATE TABLE trades (id INTEGER PRIMARY KEY, department_id INTEGER, name TEXT);
      CREATE TABLE record_types (id INTEGER PRIMARY KEY, department_id INTEGER);
      CREATE TABLE channels (id INTEGER PRIMARY KEY, department_id INTEGER);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, channel_id INTEGER, user_id INTEGER, created_at TEXT);
      CREATE TABLE auth_sessions (
        id TEXT PRIMARY KEY, user_id INTEGER, refresh_hash TEXT, created_at TEXT,
        last_used_at TEXT, expires_at TEXT, revoked_at TEXT
      );
      CREATE TABLE field_defs (
        id INTEGER PRIMARY KEY, department_id INTEGER, scope TEXT, record_type_id INTEGER,
        key TEXT, label TEXT, type TEXT, options TEXT, required INTEGER, sort INTEGER
      );
      CREATE TABLE records (id INTEGER PRIMARY KEY, record_type_id INTEGER, department_id INTEGER, data TEXT, created_at TEXT);
      INSERT INTO departments VALUES (1, 'SSR');
      INSERT INTO record_types VALUES (1, 1);
      INSERT INTO field_defs VALUES (1, 1, 'record', 1, 'legacy', 'Legacy', 'text', NULL, 0, 0);
      INSERT INTO records VALUES (1, 1, 1, '{"legacy":"preserved"}', '2026-01-01T00:00:00.000Z');
    `);

    runMigrations(db, file);
    const backupName = fs.readdirSync(path.join(directory, 'backups')).find((name) => name.startsWith('legacy-before-001-expand-field-definitions-'));
    assert(backupName, 'file-backed migration creates pre-rebuild backup');
    const backup = new Database(path.join(directory, 'backups', backupName), { readonly: true });
    try {
      assert.equal(backup.prepare('SELECT label FROM field_defs WHERE id=1').get().label, 'Legacy');
      assert.equal(backup.pragma('table_info(field_defs)').some((column) => column.name === 'formula'), false);
    } finally {
      backup.close();
    }
    assert.equal(db.prepare('SELECT data FROM records WHERE id=1').get().data, '{"legacy":"preserved"}');
    assert(db.pragma('table_info(field_defs)').some((column) => column.name === 'formula'));
    assert(db.pragma('table_info(chat_attachments)').some((column) => column.name === 'scan_status'));
    assert(db.pragma('table_info(chat_attachment_quotas)').some((column) => column.name === 'bytes_used'));
    assert.deepEqual(JSON.parse(db.prepare('SELECT modules FROM departments WHERE id=1').get().modules),
      { camera_wall: true, telephone_exchange: true });
    runMigrations(db, file);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get().count, 17);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='custom_field_files'").get().count, 1);
  } finally {
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function run() {
  const cases = [
    ['1+2', {}, 3], ['3*4', {}, 12], ['8/2', {}, 4], ['8-3', {}, 5],
    ['-4+6', {}, 2], ['(2+3)*4', {}, 20], ['10/4', {}, 2.5],
    ['2+3*4', {}, 14], ['1+2+3', {}, 6], ['20-5-3', {}, 12],
    ['2*3*4', {}, 24], ['12/3/2', {}, 2], ['5>=5', {}, true],
    ['5>4', {}, true], ['4<5', {}, true], ['5<=5', {}, true],
    ['3=3', {}, true], ['3!=4', {}, true], ['AND(TRUE,TRUE)', {}, true],
    ['OR(FALSE,TRUE)', {}, true], ['NOT(FALSE)', {}, true], ['IF(2>1,5,0)', {}, 5],
    ['SUM(1,2,3,4)', {}, 10], ['ROUND(3.14159,2)', {}, 3.14],
    ['MIN(4,2,8)', {}, 2], ['MAX(4,2,8)', {}, 8], ['ABS(-9)', {}, 9],
    ['CONCAT("EC","MS")', {}, 'ECMS'], ['1=1 AND 2=2', {}, true],
    ['1=2 OR 2=2', {}, true], ['IF(FALSE,10/0,7)', {}, 7], ['ROUND(2.555,2)', {}, 2.56],
    ['SUM()', {}, 0], ['MIN(-1,0,1)', {}, -1], ['MAX(-1,0,1)', {}, 1],
    ['DAYS_BETWEEN("2026-01-01","2026-01-03")', {}, 2],
    ['HOURS_BETWEEN("2026-01-01T00:00:00Z","2026-01-01T12:00:00Z")', {}, 12],
    ['hours*rate', { hours: 3, rate: 10 }, 30],
    ['IF(status="Delayed",1,0)', { status: 'Delayed' }, 1],
    ['NOT(1>2)', {}, true],
  ];
  for (const [source, values, expected] of cases) {
    assert.deepStrictEqual(formula.evaluate(formula.parseFormula(source), values), expected, source);
  }

  for (const source of ['process.exit()', 'require("fs")', 'globalThis.process', 'constructor.constructor("return 1")()']) {
    assert.throws(() => formula.validateFormulaDefinitions([{ key: 'calculated', formula: source }]));
  }
  assert.throws(() => formula.evaluate(formula.parseFormula('1/0')));
  assert.throws(() => formula.validateFormulaDefinitions([
    { key: 'a', formula: 'b+1' }, { key: 'b', formula: 'a+1' },
  ]), /cycle/i);
  const calculated = formula.calculateFields([
    { key: 'hours', type: 'number' },
    { key: 'rate', type: 'number' },
    { key: 'amount', type: 'calculated', formula: 'hours*rate' },
    { key: 'total', type: 'calculated', formula: 'amount+5' },
  ], { hours: 2, rate: 10 });
  assert.deepStrictEqual([calculated.amount, calculated.total], [20, 25]);

  assert.equal(conditionsMatch({ all: [
    { field: 'status', op: 'eq', value: 'Delayed' },
    { field: 'days', op: 'gte', value: 3 },
  ] }, { status: 'Delayed', days: 4 }), true);
  assert.equal(conditionsMatch({ any: [
    { field: 'status', op: 'eq', value: 'Open' },
    { field: 'tags', op: 'contains', value: 'urgent' },
  ] }, { status: 'Closed', tags: ['urgent'] }), true);
  assert.equal(formConditions.matches({ field: 'status', op: 'eq', value: 'Delayed' }, { status: 'Open' }), false);
  assert.equal(formConditions.matches({ field: 'status', op: 'eq', value: 'Delayed' }, { status: 'Delayed' }), true);

  const validated = validate([
    { key: 'status', label: 'Status', type: 'select', options: [{ value: 'Open', label: 'Open', active: true }], required: true },
    { key: 'reason', label: 'Reason', type: 'text', required_when: { field: 'status', op: 'eq', value: 'Delayed' } },
    { key: 'amount', label: 'Amount', type: 'calculated', formula: 'hours*rate' },
    { key: 'hours', label: 'Hours', type: 'number' },
    { key: 'rate', label: 'Rate', type: 'number' },
  ], { status: 'Open', hours: 2, rate: 10 });
  assert.equal(validated.ok, true);
  assert.equal(validated.data.amount, 20);
  assert.equal(validate([
    { key: 'status', label: 'Status', type: 'select', options: ['Delayed'] },
    { key: 'reason', label: 'Reason', type: 'text', required_when: { field: 'status', op: 'eq', value: 'Delayed' } },
  ], { status: 'Delayed' }).ok, false);
  testFileBackedMigrationBackup();
}

module.exports = { run };
