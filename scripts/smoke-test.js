// End-to-end smoke test: boots the server on a random port with an in-memory DB and exercises the main flows.
require('./ui-test-preload');
process.env.NODE_ENV = 'test';
require('../server/config');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('node:crypto');
for (const key of Object.keys(process.env)) {
  if (key.startsWith('SUPABASE_')) process.env[key] = '';
  if (key.startsWith('ASTERISK_AMI_')) process.env[key] = '';
  if (key.startsWith('TRACCAR_')) process.env[key] = '';
}
process.env.SSR_CAMERA_HEALTH_WORKER_ENABLED = '';
process.env.TRACCAR_SYNC_WORKER_ENABLED = '';
process.env.ECMS_BIOMETRIC_ADAPTER = '';
process.env.ECMS_NOTIFICATION_ADAPTER = '';
const privateDocumentDir = fs.mkdtempSync(path.join(os.tmpdir(), `ems-private-documents-smoke-${process.pid}-`));
const privateFieldFileDir = fs.mkdtempSync(path.join(os.tmpdir(), `ems-field-files-smoke-${process.pid}-`));
process.env.PRIVATE_DOCUMENT_DIR = privateDocumentDir;
process.env.PRIVATE_FIELD_FILE_DIR = privateFieldFileDir;
console.log('  Smoke-test safety: SUPABASE_* variables cleared; private documents isolated in a temp directory.');
const usePostgres = process.env.DB_BACKEND === 'pg';
if (usePostgres) {
  if (process.env.ECMS_PG_SMOKE_LOCAL !== '1' || !process.env.DATABASE_URL) {
    throw new Error('PostgreSQL smoke tests require ECMS_PG_SMOKE_LOCAL=1 and an explicit local DATABASE_URL.');
  }
  const localUrl = new URL(process.env.DATABASE_URL);
  if (!['localhost', '127.0.0.1', '::1'].includes(localUrl.hostname)) {
    throw new Error('PostgreSQL smoke tests may only connect to a loopback host.');
  }
  for (const key of ['sslmode', 'ssl', 'sslcert', 'sslkey', 'sslrootcert']) localUrl.searchParams.delete(key);
  const pgConfig = require('../server/pg-config');
  pgConfig.poolOptions = (max = 10) => ({
    connectionString: localUrl.toString(),
    ssl: false,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
  delete process.env.DB_FILE;
  process.env.DB_BACKEND = 'pg';
} else {
  process.env.DB_FILE = ':memory:';
  process.env.DB_BACKEND = 'sqlite';
}
process.env.ALLOW_LOCAL_CAMERA_PROBE = '1';
const { spawnSync } = require('child_process');
const http = require('http');
const net = require('node:net');
const assert = require('assert');
const Database = require('better-sqlite3');
const proofDir = path.join(os.tmpdir(), `ems-private-media-smoke-${process.pid}`);
process.env.PRIVATE_MEDIA_DIR = proofDir;
process.env.CHAT_ATTACHMENT_MIN_FREE_PERCENT = '0';
process.env.CHAT_ATTACHMENT_USER_QUOTA_BYTES = '128';
const { io } = require('socket.io-client');

let base; const tokens = {};
async function api(method, url, body, who, extraHeaders = {}) {
  const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: 'Bearer ' + tokens[who] } : {}), ...extraHeaders }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data, setCookie: res.headers.get('set-cookie') };
}
const ok = (name) => console.log('  PASS', name);

(async () => {
  if (usePostgres) {
    const setup = spawnSync(process.execPath, [path.join(__dirname, 'pg-smoke-setup.js')], {
      cwd: path.join(__dirname, '..'),
      env: process.env,
      encoding: 'utf8',
    });
    if (setup.status !== 0) throw new Error(`Local PostgreSQL fixture setup failed: ${setup.stderr || setup.stdout}`);
    if (setup.stdout) process.stdout.write(setup.stdout);
  }
  require('./production-seed.test').run();
  ok('production and Vercel seed guard, explicit seed opt-in, and local demo seeding');
  const { start } = require('../server');
  const { db } = require('../server/db');
  const seedLogs = [];
  const originalConsoleLog = console.log;
  console.log = (...args) => {
    seedLogs.push(args.join(' '));
    originalConsoleLog(...args);
  };
  let server;
  try {
    server = await start(0);
  } finally {
    console.log = originalConsoleLog;
  }
  base = `http://localhost:${server.address().port}`;
  try {
    const localHttp = await fetch(`${base}/api/health`);
    assert.equal(localHttp.headers.get('strict-transport-security'), null, 'plain HTTP must not receive HSTS');
    const forwardedHttps = await fetch(`${base}/api/health`, { headers: { 'x-forwarded-proto': 'https' } });
    assert.equal(forwardedHttps.headers.get('strict-transport-security'), 'max-age=15552000; includeSubDomains');
    const forwardedHttpsChain = await fetch(`${base}/api/health`, { headers: { 'x-forwarded-proto': 'https,http' } });
    assert.equal(forwardedHttpsChain.headers.get('strict-transport-security'), 'max-age=15552000; includeSubDomains');
    ok('HSTS is set only for HTTPS requests');
    assert(!seedLogs.some((line) => /password|ecms123|owner123/i.test(line)), 'demo seeding must not print credentials');
    ok('demo seeding does not print credentials');
    require('./custom-fields.test').run();
    ok('custom-field formulas, conditions and validation including injection rejection');
    const { createRouteGeneration } = require('../public/route-generation');
    const routeGeneration = createRouteGeneration();
    const firstRoute = routeGeneration.next();
    const secondRoute = routeGeneration.next();
    assert.equal(routeGeneration.isCurrent(firstRoute), false);
    assert.equal(routeGeneration.isCurrent(secondRoute), true);
    ok('async view generations prevent stale route renders');

    const legacy = new Database(':memory:');
    legacy.exec(`
      CREATE TABLE departments (id INTEGER PRIMARY KEY, code TEXT, name TEXT);
      CREATE TABLE users (id INTEGER PRIMARY KEY, trade_id INTEGER, created_at TEXT);
      CREATE TABLE trades (id INTEGER PRIMARY KEY, department_id INTEGER, name TEXT, active INTEGER);
      CREATE TABLE record_types (id INTEGER PRIMARY KEY, department_id INTEGER, active INTEGER);
      CREATE TABLE channels (id INTEGER PRIMARY KEY, department_id INTEGER);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, channel_id INTEGER, user_id INTEGER, created_at TEXT);
      CREATE TABLE auth_sessions (
        id TEXT PRIMARY KEY, user_id INTEGER, refresh_hash TEXT, created_at TEXT,
        last_used_at TEXT, expires_at TEXT, revoked_at TEXT
      );
      CREATE TABLE field_defs (
        id INTEGER PRIMARY KEY, department_id INTEGER, scope TEXT CHECK(scope IN ('task','record','employee')),
        record_type_id INTEGER, key TEXT, label TEXT, type TEXT CHECK(type IN ('text','select')),
        options TEXT, required INTEGER, sort INTEGER
      );
      CREATE TABLE records (
        id INTEGER PRIMARY KEY, record_type_id INTEGER, department_id INTEGER, data TEXT,
        created_by INTEGER, created_at TEXT, updated_at TEXT
      );
      INSERT INTO departments VALUES (1,'SSR','SSR');
      INSERT INTO users VALUES (1,1,'2026-01-01T00:00:00.000Z');
      INSERT INTO trades VALUES (1,1,'Operator',1);
      INSERT INTO record_types VALUES (1,1,1);
      INSERT INTO messages VALUES (1,1,1,'2026-01-01T00:00:00.000Z');
      INSERT INTO field_defs VALUES (1,1,'record',1,'camera_name','Camera name','text',NULL,1,0);
      INSERT INTO records VALUES (1,1,1,'{"camera_name":"Gate camera"}',1,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');
    `);
    const { run: runMigrations } = require('../server/migrate');
    runMigrations(legacy, ':memory:');
    runMigrations(legacy, ':memory:');
    assert.equal(legacy.prepare('SELECT data FROM records WHERE id=1').get().data, '{"camera_name":"Gate camera"}');
    legacy.prepare("UPDATE field_defs SET type='multiselect' WHERE id=1").run();
    assert.equal(legacy.prepare('SELECT type FROM field_defs WHERE id=1').get().type, 'multiselect');
    assert.equal(legacy.prepare('SELECT COUNT(*) AS n FROM employee_trades WHERE user_id=1 AND trade_id=1').get().n, 1);
    assert.equal(legacy.prepare("SELECT COUNT(*) AS n FROM records_fts WHERE records_fts MATCH 'camera'").get().n, 1);
    assert.equal(legacy.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get().n, 17);
    assert.equal(legacy.prepare('SELECT COUNT(*) AS n FROM sqlite_master WHERE type=? AND name=?').get('table', 'custom_field_files').n, 1);
    assert.equal(legacy.prepare('SELECT COUNT(*) AS n FROM sqlite_master WHERE type=? AND name=?').get('table', 'offline_login_devices').n, 1);
    assert.equal(legacy.prepare('SELECT device_id FROM auth_sessions LIMIT 1').get()?.device_id ?? null, null);
    assert.deepEqual(legacy.prepare('SELECT enabled,max_age_days FROM offline_login_policy WHERE id=1').get(),
      { enabled: 0, max_age_days: 7 });
    legacy.prepare(`INSERT INTO offline_login_devices (id,user_id,name,created_at)
      VALUES ('legacy-test-device-one',1,'Test device',?)`).run(new Date().toISOString());
    assert.throws(() => legacy.prepare(`INSERT INTO offline_login_devices (id,user_id,name,created_at)
      VALUES ('legacy-test-device-two',1,'Second device',?)`).run(new Date().toISOString()), /UNIQUE constraint failed/);
    legacy.prepare("UPDATE offline_login_devices SET revoked_at=? WHERE id='legacy-test-device-one'")
      .run(new Date().toISOString());
    legacy.prepare(`INSERT INTO offline_login_devices (id,user_id,name,created_at)
      VALUES ('legacy-test-device-two',1,'Replacement device',?)`).run(new Date().toISOString());
    legacy.prepare(`INSERT INTO auth_sessions (id,user_id,device_id)
      VALUES ('legacy-test-session',1,'legacy-test-device-two')`).run();
    assert.equal(legacy.prepare('SELECT voice_storage_key FROM messages WHERE id=1').get().voice_storage_key, null);
    assert.deepEqual(JSON.parse(legacy.prepare('SELECT modules FROM departments WHERE id=1').get().modules),
      { camera_wall: true, telephone_exchange: true });
    legacy.close();
    ok('custom-field migrations upgrade a legacy seeded database idempotently without losing records');
    require('./offline-chat.test').run();
    ok('offline chat queue ordering and client-id reconciliation');

    for (const [u, p] of [['owner', 'owner123'], ['auditor', 'ecms123'], ['itadmin', 'ecms123'], ['cler.head', 'ecms123'], ['clerk1', 'ecms123'], ['tech.head', 'ecms123'], ['tech.sup', 'ecms123'], ['tech.elec', 'ecms123'], ['tech.plumb', 'ecms123'], ['sec.head', 'ecms123'], ['sec.guard1', 'ecms123'], ['ssr.head', 'ecms123'], ['ssr.op1', 'ecms123'], ['acc.head', 'ecms123'], ['acct1', 'ecms123'], ['sup.head', 'ecms123'], ['store1', 'ecms123'], ['veh.head', 'ecms123'], ['driver1', 'ecms123']]) {
      const r = await api('POST', '/api/auth/login', { username: u, password: p });
      assert.equal(r.status, 200, 'login ' + u); tokens[u] = r.data.token;
    }
    const defaultOfflinePolicy = await api('GET', '/api/auth/offline-policy', null, 'owner');
    assert.equal(defaultOfflinePolicy.status, 200);
    assert.deepEqual(defaultOfflinePolicy.data, {
      enabled: false,
      max_age_days: 7,
      allowed_roles: ['head', 'supervisor', 'staff', 'field'],
    });
    assert.equal((await api('GET', '/api/auth/offline-policy', null, 'tech.head')).status, 403);
    assert.equal((await api('PUT', '/api/auth/offline-policy', {
      enabled: true, max_age_days: 7,
    }, 'tech.head')).status, 403);
    assert.equal((await api('PUT', '/api/auth/offline-policy', {
      enabled: true, max_age_days: 8,
    }, 'owner')).status, 400);
    assert.equal((await api('PUT', '/api/auth/offline-policy', {
      enabled: true, max_age_days: 0,
    }, 'owner')).status, 400);
    const techHeadId = Number((await db.prepare("SELECT id FROM users WHERE username='tech.head'").get()).id);
    const disabledDeviceEnrollment = await api('POST', '/api/auth/offline-devices', {
      user_id: techHeadId, name: 'Test device', current_password: 'owner123',
    }, 'owner');
    assert.equal(disabledDeviceEnrollment.status, 409, JSON.stringify(disabledDeviceEnrollment.data));
    assert.equal((await api('POST', '/api/auth/offline-devices', {
      user_id: techHeadId, name: 'Test device', current_password: 'wrong',
    }, 'owner')).status, 400);
    assert.equal((await api('GET', '/api/auth/offline-devices', null, 'tech.head')).status, 403);
    assert.equal((await api('GET', '/api/auth/offline-devices', null, 'auditor')).status, 200);
    assert.equal((await api('POST', '/api/auth/offline-devices', {
      user_id: techHeadId, name: 'Test device', current_password: 'owner123',
    }, 'tech.head')).status, 403);
    const enabledOfflinePolicy = await api('PUT', '/api/auth/offline-policy', {
      enabled: true, max_age_days: 3,
    }, 'owner');
    assert.equal(enabledOfflinePolicy.status, 200);
    assert.equal(enabledOfflinePolicy.data.enabled, true);
    assert.equal(enabledOfflinePolicy.data.max_age_days, 3);
    const policyAudit = await db.prepare(`SELECT detail FROM audit_log
      WHERE action='update' AND entity='offline_login_policy' ORDER BY id DESC LIMIT 1`).get();
    assert.deepEqual(JSON.parse(policyAudit.detail), {
      enabled: true,
      max_age_days: 3,
      allowed_roles: ['head', 'supervisor', 'staff', 'field'],
    });
    const enrollment = await api('POST', '/api/auth/offline-devices', {
      user_id: techHeadId, name: 'Shared office phone', current_password: 'owner123',
    }, 'owner');
    assert.equal(enrollment.status, 201);
    const firstDevice = enrollment.data.device;
    assert.equal(firstDevice.user_id, techHeadId);
    assert.deepEqual(Object.keys(firstDevice).sort(),
      ['created_at', 'full_name', 'id', 'last_seen_at', 'name', 'revoked_at', 'user_id', 'username'].sort());
    assert.equal((await api('POST', '/api/auth/offline-devices', {
      user_id: techHeadId, name: 'Duplicate phone', current_password: 'owner123',
    }, 'owner')).status, 409);
    assert.equal((await db.prepare('SELECT device_id FROM auth_sessions WHERE user_id=? AND revoked_at IS NULL').get(techHeadId)).device_id,
      firstDevice.id);
    const ownerDeviceList = await api('GET', '/api/auth/offline-devices', null, 'owner');
    assert.equal(ownerDeviceList.data.devices[0].id, firstDevice.id);
    const auditorDeviceList = await api('GET', '/api/auth/offline-devices', null, 'auditor');
    assert.deepEqual(Object.keys(auditorDeviceList.data.devices[0]).sort(),
      ['created_at', 'last_seen_at', 'revoked_at'].sort());
    for (const key of ['id', 'user_id', 'username', 'full_name', 'name']) {
      assert.equal(Object.hasOwn(auditorDeviceList.data.devices[0], key), false, `Auditor device list exposes ${key}.`);
    }

    const replacement = await api('POST', `/api/auth/offline-devices/${firstDevice.id}/replace`, {
      name: 'Replacement phone', current_password: 'owner123',
    }, 'owner');
    assert.equal(replacement.status, 201);
    const secondDevice = replacement.data.device;
    assert.equal(secondDevice.user_id, techHeadId);
    assert.equal((await api('GET', '/api/me', null, 'tech.head')).status, 401,
      'Replacing a device must immediately invalidate its bound access session.');
    const replacementLogin = await api('POST', '/api/auth/login', {
      username: 'tech.head', password: 'ecms123',
    });
    assert.equal(replacementLogin.status, 200);
    tokens['tech.head'] = replacementLogin.data.token;
    const replacementCookie = replacementLogin.setCookie.split(';', 1)[0];
    assert.equal((await db.prepare('SELECT device_id FROM auth_sessions WHERE user_id=? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1')
      .get(techHeadId)).device_id, secondDevice.id, 'New login was not bound to the active device.');
    assert.equal((await api('POST', `/api/auth/offline-devices/${secondDevice.id}/revoke`, {
      current_password: 'owner123',
    }, 'tech.head')).status, 403);
    assert.equal((await api('POST', `/api/auth/offline-devices/${secondDevice.id}/revoke`, {
      current_password: 'owner123',
    }, 'owner')).status, 200);
    assert.equal((await api('GET', '/api/me', null, 'tech.head')).status, 401,
      'Revoking a device must immediately invalidate its bound access session.');
    assert.equal((await api('POST', '/api/auth/refresh', null, null, { Cookie: replacementCookie })).status, 401,
      'Revoking a device must invalidate its bound refresh session.');
    const reauthenticatedTechHead = await api('POST', '/api/auth/login', {
      username: 'tech.head', password: 'ecms123',
    });
    assert.equal(reauthenticatedTechHead.status, 200);
    tokens['tech.head'] = reauthenticatedTechHead.data.token;
    assert.equal((await db.prepare('SELECT device_id FROM auth_sessions WHERE user_id=? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1')
      .get(techHeadId)).device_id, null, 'A session must not remain bound after the device is revoked.');
    assert.equal((await db.prepare(`SELECT COUNT(*) AS count FROM audit_log
      WHERE entity='offline_login_device' AND action IN ('enroll','replace','revoke')`).get()).count, 3);
    assert.equal((await api('PUT', '/api/auth/offline-policy', {
      enabled: false, max_age_days: 7,
    }, 'owner')).status, 200);
    assert.equal((await api('POST', `/api/auth/offline-devices/${secondDevice.id}/replace`, {
      name: 'Disabled-policy phone', current_password: 'owner123',
    }, 'owner')).status, 409);
    ok('offline PIN device enrollment, redaction, policy, audit, replacement and immediate session revocation');
    const cookiePair = (response) => response.setCookie && response.setCookie.split(';', 1)[0];
    const originalLogin = await api('POST', '/api/auth/login', { username: 'tech.sup', password: 'ecms123' });
    const staleCookie = cookiePair(originalLogin);
    assert(staleCookie && staleCookie.startsWith('ecms_refresh='));
    const rotatedSession = await api('POST', '/api/auth/refresh', null, null, { Cookie: staleCookie });
    assert.equal(rotatedSession.status, 200);
    const currentCookie = cookiePair(rotatedSession);
    assert(currentCookie && currentCookie !== staleCookie);
    assert.equal((await api('POST', '/api/auth/refresh', null, null, { Cookie: staleCookie })).status, 401);
    assert.equal((await api('POST', '/api/auth/logout', null, null, { Cookie: staleCookie })).status, 200);
    assert.equal((await api('POST', '/api/auth/refresh', null, null, { Cookie: currentCookie })).status, 401);
    ok('logout with a stale rotated refresh cookie revokes its active session');
    const pendingLogoutLogin = await api('POST', '/api/auth/login', { username: 'tech.sup', password: 'ecms123' });
    const pendingLogoutCookie = cookiePair(pendingLogoutLogin);
    assert.equal(pendingLogoutLogin.status, 200);
    assert(pendingLogoutCookie && pendingLogoutCookie.startsWith('ecms_refresh='));
    assert.equal((await api('POST', '/api/auth/logout', null, null, { Cookie: pendingLogoutCookie })).status, 200);
    assert.equal((await api('POST', '/api/auth/refresh', null, null, { Cookie: pendingLogoutCookie })).status, 401);
    assert.equal((await api('POST', '/api/auth/login', { username: 'tech.sup', password: 'ecms123' })).status, 200);
    ok('confirmed logout revokes refresh session; password login is required');
    let kioskPin = await api('POST', '/api/auth/kiosk-pin', { current_password: 'ecms123', pin: '123456' }, 'tech.elec');
    assert.equal(kioskPin.status, 200); assert.equal(kioskPin.data.enabled, true);
    assert.equal((await api('POST', '/api/auth/login', { username: 'tech.elec', pin: '000000' })).status, 401);
    kioskPin = await api('POST', '/api/auth/login', { username: 'tech.elec', pin: '123456' });
    assert.equal(kioskPin.status, 200); tokens['tech.elec'] = kioskPin.data.token;
    assert.match(kioskPin.setCookie, /Max-Age=28800/);
    const kioskMe = await api('GET', '/api/me', null, 'tech.elec');
    assert.equal(kioskMe.data.kiosk_pin_enabled, true); assert.equal(Object.hasOwn(kioskMe.data, 'kiosk_pin_hash'), false);
    assert.equal((await api('POST', '/api/auth/kiosk-pin', { current_password: 'wrong', pin: '654321' }, 'tech.elec')).status, 400);
    ok('kiosk PIN setup, invalid PIN rejection, login and hash privacy');
    assert.equal((await api('POST', '/api/auth/login', { username: 'owner', password: 'bad' })).status, 401); ok('login + wrong password rejected');

    const depts = (await api('GET', '/api/departments', null, 'owner')).data;
    assert.equal(depts.length, 8); assert(depts.find((d) => d.code === 'SSR')); ok('8 departments incl. SSR');
    assert.equal((await api('GET', '/api/departments', null, 'tech.elec')).data.length, 1); ok('staff sees only own department');

    const tech = depts.find((d) => d.code === 'TECH'); const ssr = depts.find((d) => d.code === 'SSR');
    const veh = depts.find((d) => d.code === 'VEH');
    assert.equal(ssr.modules.camera_wall, true);
    assert.equal(ssr.modules.telephone_exchange, true);
    assert.equal(veh.modules.fleet_gps, true);
    const customDepartment = await api('POST', '/api/departments', {
      code: 'QC', name: 'Quality Control', icon: '🏢',
    }, 'owner');
    assert.equal(customDepartment.status, 201);
    assert.equal(customDepartment.data.modules.camera_wall, false);
    for (const key of ['fleet_gps', 'security', 'supply', 'technical', 'clerical', 'accounts']) {
      assert.equal(customDepartment.data.modules[key], false, `A new custom department enabled ${key} by default.`);
    }
    for (const path of [
      `/api/vehicles?dept=${customDepartment.data.id}`,
      `/api/security/handovers?dept=${customDepartment.data.id}`,
      `/api/supply/items?dept=${customDepartment.data.id}`,
      `/api/tech/pm?dept=${customDepartment.data.id}`,
      `/api/clerical/templates?dept=${customDepartment.data.id}`,
      `/api/accounts/chart?dept=${customDepartment.data.id}`,
    ]) {
      const response = await api('GET', path, null, 'owner');
      assert.equal(response.status, 404, `${path} must be unavailable while its module is disabled.`);
      assert.equal(response.data.code, 'department_module_disabled', `${path} must identify the disabled module.`);
    }
    const disabledCameraType = await api('POST', '/api/record-types', {
      department_id: customDepartment.data.id, code: 'camera', name: 'Camera',
    }, 'owner');
    assert.equal(disabledCameraType.status, 404);
    assert.equal(disabledCameraType.data.code, 'department_module_disabled');
    assert.equal((await api('PUT', `/api/departments/${customDepartment.data.id}/modules`, {
      modules: { telephone_exchange: true },
    }, 'owner')).status, 400);
    assert.equal((await api('PUT', `/api/departments/${customDepartment.data.id}/modules`, {
      modules: { unknown_module: true },
    }, 'owner')).status, 400);
    const customModuleId = customDepartment.data.id;
    const enabledCustomModules = await api('PUT', `/api/departments/${customModuleId}/modules`, {
      modules: { fleet_gps: true, security: true, supply: true, technical: true, clerical: true, accounts: true },
    }, 'owner');
    assert.equal(enabledCustomModules.status, 200);
    for (const key of ['fleet_gps', 'security', 'supply', 'technical', 'clerical', 'accounts']) {
      assert.equal(enabledCustomModules.data.modules[key], true, `The owner could not enable custom ${key}.`);
    }
    assert.equal((await api('GET', `/api/vehicles?dept=${customModuleId}`, null, 'owner')).data.department_id, customModuleId);
    assert.equal((await api('GET', `/api/vehicles?dept=${customModuleId}`, null, 'tech.elec')).status, 403);
    assert.equal((await api('GET', `/api/security/handovers?dept=${customModuleId}`, null, 'owner')).data.department_id, customModuleId);
    assert.equal((await api('GET', `/api/security/handovers?dept=${customModuleId}`, null, 'tech.elec')).status, 403);
    assert.equal((await api('GET', `/api/supply/items?dept=${customModuleId}`, null, 'tech.elec')).status, 403);
    assert.equal((await api('GET', `/api/clerical/templates?dept=${customModuleId}`, null, 'tech.elec')).status, 403);
    assert.equal((await api('GET', `/api/accounts/chart?dept=${customModuleId}`, null, 'tech.elec')).status, 403);
    assert.equal((await api('GET', `/api/tech/pm?dept=${customModuleId}`, null, 'tech.elec')).status, 403);
    assert.equal((await api('GET', `/api/security/handovers?dept=${customModuleId}`, null, 'auditor')).status, 200);
    assert.equal((await api('POST', `/api/security/handovers?dept=${customModuleId}`, {
      department_id: customModuleId, summary: 'Auditor write denial',
    }, 'auditor')).status, 403);
    assert.equal((await api('PUT', `/api/departments/${customModuleId}/modules`, {
      modules: { camera_wall: true },
    }, 'tech.head')).status, 403);
    assert.equal((await api('PUT', `/api/departments/${customModuleId}/modules`, {
      modules: { security: false },
    }, 'owner')).status, 200);
    const disabledCustomSecurity = await api('GET', `/api/security/handovers?dept=${customModuleId}`, null, 'owner');
    assert.equal(disabledCustomSecurity.status, 404);
    assert.equal(disabledCustomSecurity.data.code, 'department_module_disabled');
    assert.equal((await api('PUT', `/api/departments/${customModuleId}/modules`, {
      modules: { security: true },
    }, 'owner')).status, 200);
    assert.equal((await api('PUT', `/api/departments/${customDepartment.data.id}/modules`, {
      modules: { camera_wall: true },
    }, 'tech.head')).status, 403);
    const enabledCustomCamera = await api('PUT', `/api/departments/${customDepartment.data.id}/modules`, {
      modules: { camera_wall: true },
    }, 'owner');
    assert.equal(enabledCustomCamera.status, 200);
    assert.equal(enabledCustomCamera.data.modules.camera_wall, true);
    const moduleAudit = await db.prepare(`SELECT detail FROM audit_log
      WHERE action='update' AND entity='department_modules' AND entity_id=? ORDER BY id DESC LIMIT 1`)
      .get(customDepartment.data.id);
    assert.deepEqual(JSON.parse(moduleAudit.detail).modules, enabledCustomCamera.data.modules);
    const disableCameraWall = await api('PUT', `/api/departments/${ssr.id}/modules`, {
      modules: { camera_wall: false },
    }, 'owner');
    assert.equal(disableCameraWall.status, 200);
    assert.equal((await api('GET', '/api/ssr/cameras/health', null, 'owner')).status, 404);
    const ssrCameraType = await db.prepare("SELECT id FROM record_types WHERE department_id=? AND code='camera'").get(ssr.id);
    assert.equal((await api('GET', `/api/records?record_type=${ssrCameraType.id}`, null, 'owner')).data.code, 'department_module_disabled');
    assert.equal((await api('GET', `/api/record-types?dept=${ssr.id}`, null, 'owner')).data.some((type) => type.code === 'camera'), false);
    assert.equal((await api('PUT', `/api/departments/${ssr.id}/modules`, {
      modules: { camera_wall: true },
    }, 'owner')).status, 200);
    assert.equal((await api('GET', '/api/ssr/exchange/live-status', null, 'owner')).status, 503);
    assert.equal((await api('PUT', `/api/departments/${ssr.id}/modules`, {
      modules: { telephone_exchange: false },
    }, 'owner')).status, 200);
    assert.deepEqual((await api('GET', '/api/ssr/exchange/extensions', null, 'owner')).data,
      { department_id: null, rows: [] });
    assert.equal((await api('PUT', `/api/departments/${ssr.id}/modules`, {
      modules: { telephone_exchange: true },
    }, 'owner')).status, 200);
    ok('department module defaults, owner-only updates, audit trail and disabled SSR API gate');
    const expiryUsers = (await api('GET', `/api/users?dept=${tech.id}`, null, 'tech.head')).data;
    const expiryEmployee = expiryUsers.find((user) => user.username === 'tech.elec');
    const expirySupervisor = expiryUsers.find((user) => user.username === 'tech.sup');
    const assignSupervisorPath = `/api/users/${expiryEmployee.id}/supervisor`;
    assert.equal((await api('PUT', assignSupervisorPath, { supervisor_id: expirySupervisor.id }, 'tech.sup')).status, 403);
    assert.equal((await api('PUT', `/api/users/${expirySupervisor.id}/supervisor`, { supervisor_id: expirySupervisor.id }, 'tech.head')).status, 400);
    const crossDeptSupervisor = await db.prepare(`INSERT INTO users
      (username,password_hash,full_name,role,department_id,active,created_at) VALUES (?,?,?,?,?,1,?)`)
      .run('expiry-cross-dept-supervisor', 'not-used', 'Cross-department supervisor', 'supervisor', ssr.id, new Date().toISOString());
    assert.equal((await api('PUT', assignSupervisorPath, { supervisor_id: crossDeptSupervisor.lastInsertRowid }, 'tech.head')).status, 400);
    await db.prepare('UPDATE users SET active=0 WHERE id=?').run(expirySupervisor.id);
    assert.equal((await api('PUT', assignSupervisorPath, { supervisor_id: expirySupervisor.id }, 'tech.head')).status, 400);
    await db.prepare('UPDATE users SET active=1 WHERE id=?').run(expirySupervisor.id);
    assert.equal((await api('PUT', assignSupervisorPath, { supervisor_id: expirySupervisor.id }, 'tech.head')).status, 200);
    assert.equal((await api('GET', `/api/users?dept=${tech.id}`, null, 'tech.head')).data.find((user) => user.id === expiryEmployee.id).supervisor_id, expirySupervisor.id);
    const supervisorAudit = await db.prepare(`SELECT detail FROM audit_log
      WHERE action='assign_supervisor' AND entity='user' AND entity_id=? ORDER BY id DESC LIMIT 1`).get(expiryEmployee.id);
    assert.deepEqual(JSON.parse(supervisorAudit.detail), { supervisor_id: expirySupervisor.id });
    assert.equal((await api('PUT', assignSupervisorPath, { supervisor_id: null }, 'tech.head')).status, 200);
    assert.equal((await api('PUT', assignSupervisorPath, { supervisor_id: expirySupervisor.id }, 'tech.head')).status, 200);
    await db.prepare('DELETE FROM users WHERE id=?').run(crossDeptSupervisor.lastInsertRowid);
    const invalidExpiryType = await api('POST', '/api/fields', {
      department_id: tech.id, scope: 'employee', label: 'Invalid expiry alert', type: 'text',
      rules: { expiry_alert_days: [30] },
    }, 'tech.head');
    assert.equal(invalidExpiryType.status, 400);
    const invalidExpiryThreshold = await api('POST', '/api/fields', {
      department_id: tech.id, scope: 'employee', label: 'Invalid expiry days', type: 'date',
      rules: { expiry_alert_days: [30, -1] },
    }, 'tech.head');
    assert.equal(invalidExpiryThreshold.status, 400);
    const expiryField = await api('POST', '/api/fields', {
      department_id: tech.id, scope: 'employee', label: 'Passport expiry', type: 'date',
      rules: { expiry_alert_days: '30, 7, 1' }, view_roles: ['head', 'supervisor'],
    }, 'tech.head');
    const headOnlyExpiryField = await api('POST', '/api/fields', {
      department_id: tech.id, scope: 'employee', label: 'Head-only expiry', type: 'date',
      rules: { expiry_alert_days: [30, 7, 1] }, view_roles: ['head'],
    }, 'tech.head');
    const defaultExpiryField = await api('POST', '/api/fields', {
      department_id: tech.id, scope: 'employee', label: 'Default expiry', type: 'date',
    }, 'tech.head');
    const expiredDateField = await api('POST', '/api/fields', {
      department_id: tech.id, scope: 'employee', label: 'Expired document', type: 'date',
    }, 'tech.head');
    assert.equal(expiryField.status, 201); assert.equal(headOnlyExpiryField.status, 201);
    assert.equal(defaultExpiryField.status, 201); assert.equal(expiredDateField.status, 201);
    const expiryDefinitions = (await api('GET', `/api/fields?dept=${tech.id}&scope=employee`, null, 'tech.head')).data;
    assert.deepEqual(expiryDefinitions.find((field) => field.id === expiryField.data.id).rules.expiry_alert_days, [30, 7, 1]);
    const { runEmployeeExpiryAlerts } = require('../server/employee-expiry');
    const expiryDate = '2025-01-31';
    await db.prepare('UPDATE users SET custom=? WHERE id=?').run(JSON.stringify({
      passport_expiry: expiryDate,
      head_only_expiry: expiryDate,
      default_expiry: expiryDate,
      expired_document: '2024-12-31',
    }), expiryEmployee.id);
    const expiryToday = (value) => new Date(`${value}T12:00:00.000Z`);
    const expiryAt30Days = await runEmployeeExpiryAlerts(() => expiryToday('2025-01-01'));
    assert.equal(expiryAt30Days.alerted, 3);
    assert(expiryAt30Days.alerts.some((alert) => alert.field_id === expiryField.data.id
      && alert.threshold_days === 30
      && alert.recipient_ids.includes(expirySupervisor.id)
      && alert.recipient_ids.length === 2));
    assert(expiryAt30Days.alerts.some((alert) => alert.field_id === headOnlyExpiryField.data.id
      && alert.recipient_ids.length === 1
      && alert.recipient_ids[0] !== expirySupervisor.id));
    assert(expiryAt30Days.alerts.some((alert) => alert.field_id === defaultExpiryField.data.id
      && alert.threshold_days === 30));
    assert.equal((await runEmployeeExpiryAlerts(() => expiryToday('2025-01-01'))).alerted, 0);
    assert.equal((await runEmployeeExpiryAlerts(() => expiryToday('2025-01-02'))).alerted, 0);
    assert.equal((await runEmployeeExpiryAlerts(() => expiryToday('2025-01-24'))).alerted, 2);
    assert.equal((await runEmployeeExpiryAlerts(() => expiryToday('2025-01-30'))).alerted, 2);
    const expiryList = await api('GET', `/api/employee-expiry?dept=${tech.id}`, null, 'tech.head');
    assert.equal(expiryList.status, 200);
    assert.equal(expiryList.data.rows.find((row) => row.field_id === expiredDateField.data.id && row.employee_id === expiryEmployee.id).status, 'expired');
    assert.equal(expiryList.data.rows.find((row) => row.field_id === expiryField.data.id && row.employee_id !== expiryEmployee.id).status, 'not_set');
    assert.equal(expiryList.data.rows.find((row) => row.field_id === expiryField.data.id && row.employee_id === expiryEmployee.id).alert_thresholds.length, 3);
    assert.equal((await api('GET', `/api/employee-expiry?dept=${tech.id}`, null, 'tech.sup')).status, 403);
    assert.equal((await api('GET', `/api/employee-expiry?dept=${tech.id}`, null, 'auditor')).status, 403);
    const visibleExpiredBadgeField = await api('POST', '/api/fields', {
      department_id: tech.id, scope: 'employee', label: 'Visible expired badge', type: 'date',
      view_roles: ['head', 'supervisor'],
    }, 'tech.head');
    const visibleSoonBadgeField = await api('POST', '/api/fields', {
      department_id: tech.id, scope: 'employee', label: 'Visible soon badge', label_ur: 'جلد ختم ہونے والا', type: 'date',
      view_roles: ['head', 'supervisor'],
    }, 'tech.head');
    const headOnlyBadgeField = await api('POST', '/api/fields', {
      department_id: tech.id, scope: 'employee', label: 'Head-only badge', type: 'date',
      view_roles: ['head'],
    }, 'tech.head');
    assert.equal(visibleExpiredBadgeField.status, 201);
    assert.equal(visibleSoonBadgeField.status, 201);
    assert.equal(headOnlyBadgeField.status, 201);
    const badgeData = JSON.parse((await db.prepare('SELECT custom FROM users WHERE id=?').get(expiryEmployee.id)).custom || '{}');
    badgeData[visibleExpiredBadgeField.data.key] = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    badgeData[visibleSoonBadgeField.data.key] = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    badgeData[headOnlyBadgeField.data.key] = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    await db.prepare('UPDATE users SET custom=? WHERE id=?').run(JSON.stringify(badgeData), expiryEmployee.id);
    const headBadges = await api('GET', `/api/employee-expiry/badges?dept=${tech.id}`, null, 'tech.head');
    assert.equal(headBadges.status, 200);
    assert(headBadges.data.badges.some((badge) => badge.employee_id === expiryEmployee.id
      && badge.field_label === 'Visible expired badge' && badge.status === 'expired'));
    assert(headBadges.data.badges.some((badge) => badge.employee_id === expiryEmployee.id
      && badge.field_label === 'Visible soon badge' && badge.field_label_ur === 'جلد ختم ہونے والا'
      && badge.status === 'expiring_soon'));
    assert(headBadges.data.badges.some((badge) => badge.employee_id === expiryEmployee.id
      && badge.field_label === 'Head-only badge'));
    const supervisorBadges = await api('GET', `/api/employee-expiry/badges?dept=${tech.id}`, null, 'tech.sup');
    assert.equal(supervisorBadges.status, 200);
    assert(supervisorBadges.data.badges.some((badge) => badge.field_label === 'Visible soon badge'));
    assert(!supervisorBadges.data.badges.some((badge) => badge.field_label === 'Head-only badge'));
    assert(!Object.hasOwn(supervisorBadges.data.badges.find((badge) => badge.field_label === 'Visible soon badge'), 'expiry_date'));
    assert.equal((await api('GET', `/api/employee-expiry/badges?dept=${tech.id}`, null, 'ssr.head')).status, 403);
    assert.equal((await db.prepare(`SELECT COUNT(*) AS count FROM employee_expiry_alerts
      WHERE employee_id=? AND field_id=? AND expiry_date=?`).get(expiryEmployee.id, expiryField.data.id, expiryDate)).count, 3);
    ok('employee expiry badges honor field visibility and expose expiring/expired states; alerts fire once per threshold and expiry list is head-only');
    const cfg = (await api('GET', `/api/departments/${tech.id}/config`, null, 'tech.sup')).data;
    assert(cfg.taskFields.length >= 3 && cfg.trades.length >= 5); ok('department config (custom task fields + trades)');
    const presets = await api('GET', '/api/register-presets', null, 'tech.sup');
    assert.equal(presets.status, 200); assert(presets.data.some((preset) => preset.id === 'tradesman-job-card'));
    const jobCard = await api('POST', '/api/register-presets/tradesman-job-card/apply', { department_id: tech.id }, 'tech.head');
    assert.equal(jobCard.status, 201); assert.equal(jobCard.data.field_count, 10);
    assert.equal((await api('POST', '/api/records', { record_type_id: jobCard.data.id, data: { job: 'Invalid delayed job', status: 'Delayed' } }, 'tech.head')).status, 400);
    const hiddenFieldWrite = await api('POST', '/api/records', {
      record_type_id: jobCard.data.id,
      data: { job: 'Invalid hidden value', status: 'Open', reason_for_delay: 'Should not be accepted' },
    }, 'tech.head');
    assert.equal(hiddenFieldWrite.status, 400);
    const delayedJob = await api('POST', '/api/records', {
      record_type_id: jobCard.data.id,
      data: { job: 'Delayed job', status: 'Delayed', reason_for_delay: 'Waiting for parts' },
    }, 'tech.head');
    assert.equal(delayedJob.status, 201);
    const reopenedJob = await api('PUT', `/api/records/${delayedJob.data.id}`, {
      data: { job: 'Delayed job', status: 'Open' },
    }, 'tech.head');
    assert.equal(reopenedJob.status, 200); assert.equal(Object.hasOwn(reopenedJob.data.data, 'reason_for_delay'), false);
    const hiddenEdit = await api('PUT', `/api/records/${delayedJob.data.id}`, {
      data: { job: 'Delayed job', status: 'Open', reason_for_delay: 'Edited while hidden' },
    }, 'tech.head');
    assert.equal(hiddenEdit.status, 400);
    assert.equal((await api('DELETE', `/api/records/${delayedJob.data.id}`, null, 'tech.head')).status, 200);
    ok('conditional fields are hidden, optional, and not editable through record APIs');
    const kanbanRecord = await api('POST', '/api/records', {
      record_type_id: jobCard.data.id, data: { job: 'Kanban status change', status: 'Open' },
    }, 'tech.head');
    assert.equal(kanbanRecord.status, 201);
    const deniedStatusChange = await api('PUT', `/api/records/${kanbanRecord.data.id}`, {
      data: { ...kanbanRecord.data.data, status: 'Delayed', reason_for_delay: 'Wait for parts' },
    }, 'tech.elec');
    assert.equal(deniedStatusChange.status, 403);
    const statusChange = await api('PUT', `/api/records/${kanbanRecord.data.id}`, {
      data: { ...kanbanRecord.data.data, status: 'Delayed', reason_for_delay: 'Wait for parts' },
    }, 'tech.head');
    assert.equal(statusChange.status, 200); assert.equal(statusChange.data.data.status, 'Delayed');
    const statusEvent = await db.prepare("SELECT changes FROM record_events WHERE record_id=? AND type='updated' ORDER BY id DESC LIMIT 1").get(kanbanRecord.data.id);
    assert.deepEqual(JSON.parse(statusEvent.changes).status, { from: 'Open', to: 'Delayed' });
    await api('DELETE', `/api/records/${kanbanRecord.data.id}`, null, 'tech.head');
    ok('register status changes use record authorization, validation and event history');
    let agedJob = await api('POST', '/api/records', { record_type_id: jobCard.data.id, data: { job: 'Aging job', status: 'Open' } }, 'tech.head');
    assert.equal(agedJob.status, 201);
    await db.prepare('UPDATE records SET created_at=? WHERE id=?').run(new Date(Date.now() - 4 * 86400000).toISOString(), agedJob.data.id);
    const followUpRule = (await api('GET', `/api/rules?dept=${tech.id}`, null, 'tech.head')).data.find((rule) => rule.record_type_id === jobCard.data.id);
    assert(followUpRule); assert.equal((await api('POST', `/api/rules/${followUpRule.id}/run`, {}, 'tech.head')).data.matched, 1);
    assert.equal((await api('POST', `/api/rules/${followUpRule.id}/run`, {}, 'tech.head')).data.matched, 1);
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM rule_runs WHERE rule_id=?').get(followUpRule.id)).count, 1);
    await api('PUT', `/api/rules/${followUpRule.id}`, { name: 'Restore Rule Baseline' }, 'tech.head');
    const ruleVersions = await api('GET', `/api/schema-versions?dept=${tech.id}`, null, 'tech.head');
    const ruleBaseline = ruleVersions.data.find((version) => version.note === 'Updated rule Restore Rule Baseline');
    assert(ruleBaseline);
    await api('PUT', `/api/rules/${followUpRule.id}`, { name: 'Changed Rule' }, 'tech.head');
    assert.equal((await api('POST', `/api/schema-versions/${ruleBaseline.id}/restore`, {}, 'tech.head')).status, 200);
    assert.equal((await api('GET', `/api/rules?dept=${tech.id}`, null, 'tech.head')).data.find((rule) => rule.id === followUpRule.id).name, 'Restore Rule Baseline');
    const csvResponse = await fetch(`${base}/api/records/export?record_type=${jobCard.data.id}`, { headers: { Authorization: `Bearer ${tokens['tech.head']}` } });
    assert.equal(csvResponse.status, 200);
    const csv = await csvResponse.text();
    const beforeImport = (await db.prepare('SELECT COUNT(*) AS count FROM records WHERE record_type_id=?').get(jobCard.data.id)).count;
    assert.equal((await api('POST', '/api/records/import/preview', { record_type_id: jobCard.data.id, csv }, 'tech.head')).data.valid, 1);
    assert.equal((await api('POST', '/api/records/import/apply', { record_type_id: jobCard.data.id, csv }, 'tech.head')).data.imported, 1);
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM records WHERE record_type_id=?').get(jobCard.data.id)).count, beforeImport + 1);
    let view = await api('POST', '/api/saved-views', { record_type_id: jobCard.data.id, name: 'Open jobs', config: { columns: ['job', 'status'], filters: { status: 'Open' }, sort: 'job', direction: 'asc' } }, 'tech.head');
    assert.equal(view.status, 201);
    const sharedView = await api('POST', '/api/saved-views', { record_type_id: jobCard.data.id, name: 'Shared jobs', shared: true, config: { columns: ['job'], filters: {}, sort: 'job' } }, 'tech.head');
    assert.equal(sharedView.status, 201);
    const workerViews = await api('GET', `/api/saved-views?record_type=${jobCard.data.id}`, null, 'tech.sup');
    assert.equal(workerViews.data.length, 1); assert.equal(workerViews.data[0].name, 'Shared jobs');
    const clockJob = await api('POST', '/api/records', {
      record_type_id: jobCard.data.id, data: { job: 'Injected clock open job', status: 'Open' },
    }, 'tech.head');
    assert.equal(clockJob.status, 201);
    const ruleStart = Date.parse('2025-01-01T00:00:00.000Z');
    const ruleAtTwoDays = ruleStart + 2 * 86400000 + 23 * 60 * 60 * 1000;
    const ruleAtThreeDays = ruleStart + 3 * 86400000;
    await db.prepare('UPDATE records SET created_at=? WHERE id=?').run(new Date(ruleStart).toISOString(), clockJob.data.id);
    await db.prepare('UPDATE record_events SET created_at=? WHERE record_id=?').run(new Date(ruleStart).toISOString(), clockJob.data.id);
    const clockRule = await api('POST', '/api/rules', {
      record_type_id: jobCard.data.id,
      name: 'Injected clock status duration',
      trigger: 'status_for',
      conditions: {
        status_field: 'status', status_value: 'Open', days: 3,
        all: [{ field: 'job', op: 'eq', value: 'Injected clock open job' }],
      },
      actions: [{ type: 'create_task', title: 'Clock probe: {{job}}' }],
    }, 'tech.head');
    assert.equal(clockRule.status, 201);
    const { runDateRule } = require('../server/routes/custom-v2/shared');
    const clockRuleRow = await db.prepare('SELECT * FROM rules WHERE id=?').get(clockRule.data.id);
    assert.equal((await runDateRule(clockRuleRow, () => new Date(ruleAtTwoDays))).matched, 0);
    const dueRun = await runDateRule(clockRuleRow, () => new Date(ruleAtThreeDays));
    assert.equal(dueRun.matched, 1); assert.equal(dueRun.warnings.length, 0);
    const clockTaskTitle = 'Clock probe: Injected clock open job';
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM tasks WHERE title=?').get(clockTaskTitle)).count, 1);
    await runDateRule(clockRuleRow, () => new Date(ruleAtThreeDays));
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM tasks WHERE title=?').get(clockTaskTitle)).count, 1);
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM rule_runs WHERE rule_id=?').get(clockRule.data.id)).count, 1);
    await db.prepare('DELETE FROM rule_runs WHERE rule_id=?').run(clockRule.data.id);
    await db.prepare('DELETE FROM rules WHERE id=?').run(clockRule.data.id);
    const clockTask = await db.prepare('SELECT id FROM tasks WHERE title=?').get(clockTaskTitle);
    await db.prepare('DELETE FROM task_events WHERE task_id=?').run(clockTask.id);
    await db.prepare('DELETE FROM tasks WHERE id=?').run(clockTask.id);
    await api('DELETE', `/api/records/${clockJob.data.id}`, null, 'tech.head');
    ok('status-duration rules use an injected clock and create one task on re-run');
    const dueField = await api('POST', '/api/fields', {
      department_id: tech.id, scope: 'record', record_type_id: jobCard.data.id,
      label: 'Due date', type: 'date',
    }, 'tech.head');
    assert.equal(dueField.status, 201);
    const dueToday = await api('POST', '/api/records', {
      record_type_id: jobCard.data.id, data: { job: 'Date window due today', status: 'Open', due_date: '2025-01-01' },
    }, 'tech.head');
    const dueAtBoundary = await api('POST', '/api/records', {
      record_type_id: jobCard.data.id, data: { job: 'Date window boundary', status: 'Open', due_date: '2025-01-07' },
    }, 'tech.head');
    assert.equal(dueToday.status, 201); assert.equal(dueAtBoundary.status, 201);
    const dateWindowRule = await api('POST', '/api/rules', {
      record_type_id: jobCard.data.id,
      name: 'Injected clock date window',
      trigger: 'date_within',
      conditions: {
        date_field: 'due_date', days_before: 5,
        all: [{ field: 'status', op: 'eq', value: 'Open' }],
      },
      actions: [{ type: 'create_task', title: 'Date window: {{job}}' }],
    }, 'tech.head');
    assert.equal(dateWindowRule.status, 201);
    const dateRuleRow = await db.prepare('SELECT * FROM rules WHERE id=?').get(dateWindowRule.data.id);
    const dateAtNoon = Date.parse('2025-01-01T12:00:00.000Z');
    const dateAtBoundary = Date.parse('2025-01-02T12:00:00.000Z');
    const todayResult = await runDateRule(dateRuleRow, () => new Date(dateAtNoon));
    assert.equal(todayResult.matched, 1);
    await runDateRule(dateRuleRow, () => new Date(dateAtNoon));
    const boundaryResult = await runDateRule(dateRuleRow, () => new Date(dateAtBoundary));
    assert.equal(boundaryResult.matched, 1); assert.equal(boundaryResult.warnings.length, 0);
    assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM tasks WHERE title LIKE 'Date window:%'").get()).count, 2);
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM rule_runs WHERE rule_id=?').get(dateWindowRule.data.id)).count, 2);
    await db.prepare('DELETE FROM rule_runs WHERE rule_id=?').run(dateWindowRule.data.id);
    await db.prepare('DELETE FROM rules WHERE id=?').run(dateWindowRule.data.id);
    const dateWindowTasks = await db.prepare("SELECT id FROM tasks WHERE title LIKE 'Date window:%'").all();
    for (const task of dateWindowTasks) {
      await db.prepare('DELETE FROM task_events WHERE task_id=?').run(task.id);
      await db.prepare('DELETE FROM tasks WHERE id=?').run(task.id);
    }
    await api('DELETE', `/api/records/${dueToday.data.id}`, null, 'tech.head');
    await api('DELETE', `/api/records/${dueAtBoundary.data.id}`, null, 'tech.head');
    await api('DELETE', `/api/fields/${dueField.data.id}`, null, 'tech.head');
    ok('date-window rules use an injected clock, include today, and run once per due date');
    const fieldForRestore = await api('POST', '/api/fields', { department_id: tech.id, scope: 'employee', label: 'Restore Check', type: 'text' }, 'tech.head');
    const fieldsAfterCreate = await api('GET', `/api/fields?dept=${tech.id}&scope=employee`, null, 'tech.head');
    const originalField = fieldsAfterCreate.data.find((field) => field.id === fieldForRestore.data.id);
    await api('PUT', `/api/fields/${originalField.id}`, { label: 'Changed Restore Check' }, 'tech.head');
    const versions = await api('GET', `/api/schema-versions?dept=${tech.id}`, null, 'tech.head');
    const originalVersion = versions.data.find((version) => version.note === 'Added field restore_check');
    assert(originalVersion);
    assert.equal((await api('POST', `/api/schema-versions/${originalVersion.id}/restore`, {}, 'tech.head')).status, 200);
    const restoredFields = await api('GET', `/api/fields?dept=${tech.id}&scope=employee`, null, 'tech.head');
    assert.equal(restoredFields.data.find((field) => field.id === originalField.id).label, 'Restore Check');
    const exportedConfig = await api('GET', `/api/configuration/export?dept=${tech.id}`, null, 'tech.head');
    assert.equal(exportedConfig.data.format, 'ecms-custom-config-v2');
    assert.equal((await api('POST', '/api/configuration/import/preview', { department_id: tech.id, configuration: exportedConfig.data.configuration }, 'tech.head')).data.valid, true);
    assert.equal((await api('POST', '/api/configuration/import/apply', { department_id: tech.id, configuration: exportedConfig.data.configuration }, 'tech.head')).status, 200);
    ok('register presets, conditional fields, scheduled rule idempotency, CSV round-trip, saved views and schema restore');
    const parentType = await api('POST', '/api/record-types', { department_id: tech.id, name: 'Smoke Parent Register' }, 'tech.head');
    const childType = await api('POST', '/api/record-types', { department_id: tech.id, name: 'Smoke Linked Register' }, 'tech.head');
    assert.equal(parentType.status, 201); assert.equal(childType.status, 201);
    await api('POST', '/api/fields', { department_id: tech.id, scope: 'record', record_type_id: parentType.data.id, key: 'parent_label', label: 'Parent label', type: 'text', required: true }, 'tech.head');
    await api('POST', '/api/fields', { department_id: tech.id, scope: 'record', record_type_id: childType.data.id, key: 'parent_link', label: 'Parent', type: 'lookup_record', lookup: { register_id: parentType.data.id } }, 'tech.head');
    const parentRecord = await api('POST', '/api/records', { record_type_id: parentType.data.id, data: { parent_label: 'Linked parent' } }, 'tech.head');
    const childRecord = await api('POST', '/api/records', { record_type_id: childType.data.id, data: { parent_link: parentRecord.data.id } }, 'tech.head');
    assert.equal(parentRecord.status, 201); assert.equal(childRecord.status, 201);
    assert.equal((await api('GET', `/api/records/${childRecord.data.id}/links`, null, 'tech.head')).data.links.length, 1);
    assert.equal((await api('DELETE', `/api/records/${parentRecord.data.id}`, null, 'tech.head')).status, 409);
    assert.equal((await api('POST', '/api/records/bulk', { action: 'archive', ids: [childRecord.data.id] }, 'tech.head')).status, 200);
    assert.equal((await api('POST', '/api/records/bulk', { action: 'restore', ids: [childRecord.data.id] }, 'tech.head')).status, 200);
    ok('record relations, linked-delete protection and atomic bulk archive/restore');
    const seedPerf = db.transaction(async () => {
      for (let index = 0; index < 5000; index++) {
        const title = `Perf marker ${index}`;
        const data = JSON.stringify({ job: title, status: 'Open' });
        const stamp = new Date(Date.now() - index * 1000).toISOString();
        const info = await db.prepare(`INSERT INTO records
          (record_type_id,department_id,data,title,status,search_text,created_by,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?)`).run(jobCard.data.id, tech.id, data, title, 'Open', title, 1, stamp, stamp);
        if (!usePostgres) {
          await db.prepare('INSERT INTO records_fts (record_id,title,search_text) VALUES (?,?,?)').run(info.lastInsertRowid, title, title);
        }
      }
    });
    await seedPerf();
    const perfStarted = Date.now();
    const perfPage = await api('GET', `/api/records?record_type=${jobCard.data.id}&page=20&page_size=100`, null, 'tech.head');
    assert.equal(perfPage.status, 200); assert.equal(perfPage.data.rows.length, 100); assert(perfPage.data.total >= 5001);
    const perfSearch = await api('GET', `/api/records?record_type=${jobCard.data.id}&q=Perf%20marker%204999&page_size=100`, null, 'tech.head');
    assert.equal(perfSearch.status, 200); assert.equal(perfSearch.data.total, 1);
    assert(Date.now() - perfStarted < 3000, '5,000-record page and search exceeded 3 seconds');
    ok('5,000-record pagination and full-text search under 3 seconds');

    // realtime
    const events = [];
    const messageEvents = [];
    const recordEvents = [];
    const sock = io(base, { auth: { token: tokens['tech.sup'] }, transports: ['websocket'] });
    await new Promise((res, rej) => { sock.on('connect', res); sock.on('connect_error', rej); });
    sock.on('task:update', (t) => events.push(t));
    sock.on('message:new', (message) => messageEvents.push(message));
    sock.on('record:change', (event) => recordEvents.push(event));

    // custom field on tasks (head adds), then a task uses it
    let r = await api('POST', '/api/fields', { department_id: tech.id, scope: 'task', label: 'Job Card No', type: 'text', required: true }, 'tech.head');
    assert.equal(r.status, 201); ok('head adds custom task field');
    const ribbonFieldId = r.data.id;
    r = await api('PUT', `/api/fields/${ribbonFieldId}`, {
      label: 'Job Card No', required: true, placeholder: 'e.g. JC-100', help_text: 'Enter the printed card number',
      type: 'text',
    }, 'tech.head');
    assert.equal(r.status, 200);
    assert.equal(r.data.key, 'job_card_no', 'Field ribbon changed the immutable field key.');
    r = await api('PUT', `/api/fields/${ribbonFieldId}`, {
      label: 'Job Card No', label_ur: 'جاب کارڈ نمبر', required: true,
      placeholder: 'e.g. JC-100', help_text: 'Enter the printed card number', type: 'text',
    }, 'tech.head');
    assert.equal(r.status, 200);
    const urduFieldList = await api('GET', `/api/fields?dept=${tech.id}&scope=task`, null, 'tech.head');
    assert.equal(urduFieldList.data.find((field) => field.id === ribbonFieldId).label_ur, 'جاب کارڈ نمبر');
    assert.equal(urduFieldList.data.find((field) => field.id === ribbonFieldId).key, 'job_card_no');
    assert.equal((await api('PUT', `/api/fields/${ribbonFieldId}`, {
      label: 'Job Card No', label_ur: '', required: true,
      placeholder: 'e.g. JC-100', help_text: 'Enter the printed card number', type: 'text',
    }, 'tech.head')).status, 200);
    const clearedUrduField = await api('GET', `/api/fields?dept=${tech.id}&scope=task`, null, 'tech.head');
    assert.equal(clearedUrduField.data.find((field) => field.id === ribbonFieldId).label_ur, null);
    assert.equal((await api('PUT', `/api/fields/${ribbonFieldId}`, {
      label: 'Job Card No', label_ur: 'جاب کارڈ نمبر', required: true, type: 'text',
    }, 'tech.elec')).status, 403);
    const usage = await api('GET', `/api/fields/${ribbonFieldId}/usage`, null, 'tech.head');
    assert.equal(usage.status, 200);
    assert.equal((await api('POST', '/api/fields/reorder', { ids: [ribbonFieldId] }, 'tech.head')).status, 200);
    assert.equal((await api('POST', `/api/fields/${ribbonFieldId}/archive`, {}, 'tech.head')).status, 200);
    assert.equal((await api('POST', `/api/fields/${ribbonFieldId}/restore`, {}, 'tech.head')).status, 200);
    assert.equal((await api('POST', '/api/fields', {
      department_id: tech.id, scope: 'task', label: 'Job Card Number copy', type: 'text',
      placeholder: 'e.g. JC-100', help_text: 'Enter the printed card number',
    }, 'tech.head')).status, 201);
    ok('field ribbon updates guidance, preserves key, reorders and archives/restores fields');
    const restrictedField = await api('POST', '/api/fields', { department_id: tech.id, scope: 'task', key: 'supervisor_note', label: 'Supervisor note', type: 'text', view_roles: ['head'], edit_roles: ['head'] }, 'tech.head');
    assert.equal(restrictedField.status, 201);
    assert.equal((await api('POST', '/api/fields', { department_id: tech.id, scope: 'task', label: 'X', type: 'text' }, 'tech.elec')).status, 403); ok('field worker cannot add fields');
    const users = (await api('GET', `/api/users?dept=${tech.id}`, null, 'tech.sup')).data;
    const elec = users.find((u) => u.username === 'tech.elec');
    const privateTask = await api('POST', '/api/tasks', { department_id: tech.id, title: 'Field visibility check', custom: { job_card_no: 'FC-1', supervisor_note: 'private' } }, 'tech.head');
    assert.equal(privateTask.status, 201);
    assert.equal((await api('GET', `/api/tasks/${privateTask.data.id}`, null, 'tech.elec')).status, 404);
    const ownFieldTask = await api('POST', '/api/tasks', {
      department_id: tech.id,
      title: 'Field worker own task',
      assignee_id: elec.id,
      custom: { job_card_no: 'FC-OWN' },
    }, 'tech.head');
    assert.equal(ownFieldTask.status, 201);
    assert.equal((await api('GET', `/api/tasks/${ownFieldTask.data.id}`, null, 'tech.elec')).status, 200);
    assert.equal((await api('GET', `/api/live?dept=${tech.id}`, null, 'tech.elec')).status, 403);
    ok('field users can view only their own task details and cannot access the live board');
    const supervisorTask = await api('GET', `/api/tasks/${privateTask.data.id}`, null, 'tech.sup');
    assert.equal(Object.hasOwn(supervisorTask.data.custom, 'supervisor_note'), false);
    assert.equal((await api('PUT', `/api/tasks/${privateTask.data.id}`, { custom: { job_card_no: 'FC-1', supervisor_note: 'changed' } }, 'tech.sup')).status, 403);
    assert.equal(Object.hasOwn(events.find((task) => task.id === privateTask.data.id)?.custom || {}, 'supervisor_note'), false);
    ok('task custom field role filtering across API and realtime payloads');
    for (const role of ['auditor', 'itadmin']) {
      for (const manager of ['tech.head', 'tech.sup']) {
        const attempted = await api('POST', '/api/users', {
          department_id: tech.id,
          username: `blocked-${role}-${manager.replace('.', '-')}`,
          full_name: 'Blocked Privileged Account',
          password: 'a-secure-test-password',
          role,
        }, manager);
        assert.equal(attempted.status, 403, `${manager} must not create ${role} accounts`);
      }
    }
    const ownerCreatedAdmin = await api('POST', '/api/users', {
      department_id: tech.id,
      username: 'owner-created-itadmin',
      full_name: 'Owner Created IT Admin',
      password: 'a-secure-test-password',
      role: 'itadmin',
    }, 'owner');
    assert.equal(ownerCreatedAdmin.status, 201);
    ok('only owners can create auditor and IT administrator accounts');
    const conversionField = await api('POST', '/api/fields', { department_id: tech.id, scope: 'employee', key: 'conversion_check', label: 'Conversion check', type: 'text' }, 'tech.head');
    assert.equal(conversionField.status, 201);
    assert.equal((await api('PUT', `/api/users/${elec.id}/custom`, { data: { conversion_check: 'not-a-number' } }, 'tech.head')).status, 200);
    const failedPreview = await api('POST', `/api/fields/${conversionField.data.id}/type-change/preview`, { type: 'number' }, 'tech.head');
    assert.equal(failedPreview.data.failed, 1);
    assert.equal((await api('POST', `/api/fields/${conversionField.data.id}/type-change/apply`, { type: 'number', confirm: true }, 'tech.head')).status, 409);
    assert.equal((await api('GET', `/api/users/${elec.id}/custom`, null, 'tech.head')).data.data.conversion_check, 'not-a-number');
    await api('PUT', `/api/users/${elec.id}/custom`, { data: { conversion_check: '42' } }, 'tech.head');
    const goodPreview = await api('POST', `/api/fields/${conversionField.data.id}/type-change/preview`, { type: 'number' }, 'tech.head');
    assert.equal(goodPreview.data.convertible, 1);
    assert.equal((await api('POST', `/api/fields/${conversionField.data.id}/type-change/apply`, { type: 'number', confirm: true }, 'tech.head')).status, 200);
    assert.equal((await api('GET', `/api/users/${elec.id}/custom`, null, 'tech.head')).data.data.conversion_check, 42);
    ok('field type conversion preview rejects incompatible data and preserves values');
    let sourceTrade = await api('POST', '/api/trades', { department_id: tech.id, name: 'Smoke Merge Source', color: '#336699' }, 'tech.head');
    let targetTrade = await api('POST', '/api/trades', { department_id: tech.id, name: 'Smoke Merge Target' }, 'tech.head');
    assert.equal(sourceTrade.status, 201); assert.equal(targetTrade.status, 201);
    assert.equal((await api('PUT', `/api/users/${elec.id}/trades`, { trades: [
      { trade_id: sourceTrade.data.id, level: 'skilled' },
      { trade_id: targetTrade.data.id, level: 'master', primary: true },
    ] }, 'tech.head')).status, 200);
    let employee = (await api('GET', `/api/users?dept=${tech.id}`, null, 'tech.sup')).data.find((u) => u.id === elec.id);
    assert.equal(employee.trades.length, 2); assert.equal(employee.trades.find((t) => t.primary_flag).id, targetTrade.data.id);
    assert.equal((await api('GET', `/api/trades/summary?dept=${tech.id}`, null, 'tech.sup')).data.find((t) => t.id === targetTrade.data.id).employee_count, 1);
    assert.equal((await api('GET', `/api/trades/summary?dept=${tech.id}`, null, 'ssr.head')).status, 403);
    assert.equal((await api('PUT', `/api/users/${elec.id}/trades`, { trades: [{ trade_id: sourceTrade.data.id, primary: true }] }, 'tech.elec')).status, 403);
    assert.equal((await api('POST', '/api/trades/merge', { source_trade_id: sourceTrade.data.id, target_trade_id: targetTrade.data.id }, 'tech.head')).status, 200);
    employee = (await api('GET', `/api/users?dept=${tech.id}`, null, 'tech.sup')).data.find((u) => u.id === elec.id);
    assert.equal(employee.trades.length, 1); assert.equal(employee.trades[0].id, targetTrade.data.id);
    assert(!(await api('GET', `/api/trades?dept=${tech.id}`, null, 'tech.sup')).data.some((t) => t.id === sourceTrade.data.id));
    assert.equal((await api('PUT', `/api/trades/${targetTrade.data.id}`, { name: 'Smoke Edited Target' }, 'tech.head')).status, 200);
    const ssrTrade = (await api('GET', `/api/trades?dept=${ssr.id}`, null, 'ssr.head')).data[0];
    assert.equal((await api('POST', '/api/users', { department_id: tech.id, username: 'cross-trade-user', full_name: 'Cross Trade', password: 'a-secure-test-password', trade_id: ssrTrade.id }, 'tech.head')).status, 400);
    ok('employee multi-trade assignments, trade summaries, scoped access, edit and merge');
    assert.equal((await api('GET', `/api/attendance?dept=${tech.id}&date=2026-99-99`, null, 'tech.sup')).status, 400);
    assert.equal((await api('GET', `/api/attendance?dept=${tech.id}`, null, 'ssr.op1')).status, 403);
    let attendance = await api('GET', `/api/attendance?dept=${tech.id}`, null, 'tech.elec');
    assert.equal(attendance.status, 200); assert.equal(attendance.data.rows.length, 1); assert.equal(attendance.data.rows[0].user_id, elec.id);
    assert.equal((await api('POST', '/api/attendance/clock', { action: 'out' }, 'tech.elec')).status, 409);
    assert.equal((await api('POST', '/api/attendance/mark', { user_id: elec.id, action: 'in', note: 'test' }, 'tech.elec')).status, 403);
    let clock = await api('POST', '/api/attendance/clock', { action: 'in' }, 'tech.elec'); assert.equal(clock.status, 201);
    assert.equal((await api('POST', '/api/attendance/clock', { action: 'in' }, 'tech.elec')).status, 409);
    assert.equal((await api('POST', '/api/attendance/mark', { user_id: elec.id, action: 'out' }, 'tech.sup')).status, 400);
    clock = await api('POST', '/api/attendance/mark', { user_id: elec.id, action: 'out', note: 'Worker left site early' }, 'tech.sup');
    assert.equal(clock.status, 200); assert.equal(clock.data.clock_out_by, (await api('GET', `/api/users?dept=${tech.id}`, null, 'tech.sup')).data.find((u) => u.username === 'tech.sup').id);
    assert.equal((await api('POST', '/api/attendance/clock', { action: 'out' }, 'tech.elec')).status, 409);
    attendance = await api('GET', `/api/attendance?dept=${tech.id}`, null, 'tech.sup');
    assert(attendance.data.rows.length > 1); assert(attendance.data.rows.find((row) => row.user_id === elec.id).clock_out_note === 'Worker left site early');
    assert.equal((await api('POST', '/api/attendance/clock', { action: 'in' }, 'auditor')).status, 403);
    assert.equal(attendance.data.attendance_qr, 'EMS-ATTEND:TECH');
    assert.equal((await api('POST', '/api/attendance/clock', { action: 'in', method: 'qr', qr_code: 'EMS-ATTEND:SSR' }, 'tech.plumb')).status, 400);
    clock = await api('POST', '/api/attendance/clock', { action: 'in', method: 'qr', qr_code: 'EMS-ATTEND:TECH:GateA' }, 'tech.plumb');
    assert.equal(clock.status, 201); assert.equal(clock.data.clock_in_method, 'qr');
    assert.equal((await api('POST', '/api/attendance/clock', { action: 'out', method: 'gps', lat: 95, lng: 74.35 }, 'tech.plumb')).status, 400);
    clock = await api('POST', '/api/attendance/clock', { action: 'out', method: 'gps', lat: 31.5204, lng: 74.3587 }, 'tech.plumb');
    assert.equal(clock.status, 200); assert.equal(clock.data.clock_out_method, 'gps'); assert.equal(clock.data.clock_out_lat, 31.5204);
    ok('department-scoped attendance, QR/GPS capture, duplicate protection, self clock and supervisor entry');
    const disabledBiometric = await api('POST', '/api/biometric/events', null, null, { Authorization: 'Bearer invalid' });
    assert.equal(disabledBiometric.status, 503); assert.equal(disabledBiometric.data.code, 'biometric_adapter_disabled');
    assert.equal((await api('GET', '/api/biometric/devices', null, 'tech.head')).status, 403);
    assert.equal((await api('POST', '/api/biometric/devices', { name: 'Forbidden device' }, 'tech.head')).status, 403);
    assert.equal((await api('POST', '/api/biometric/devices', { name: 'Forbidden device' }, 'auditor')).status, 403);
    assert.equal((await api('GET', '/api/biometric/devices', null, 'itadmin')).status, 200);
    const createdBiometricDevice = await api('POST', '/api/biometric/devices', { name: 'Synthetic attendance test' }, 'owner');
    assert.equal(createdBiometricDevice.status, 201);
    const biometricToken = createdBiometricDevice.data.token;
    assert.equal(createdBiometricDevice.data.device.token_hash, undefined);
    assert.equal((await api('GET', '/api/biometric/devices', null, 'owner')).data.devices[0].token_hash, undefined);
    const storedBiometricHash = (await db.prepare('SELECT token_hash FROM biometric_devices WHERE id=?').get(createdBiometricDevice.data.device.id)).token_hash;
    assert.equal(storedBiometricHash, crypto.createHash('sha256').update(biometricToken).digest('hex'));
    assert.notEqual(storedBiometricHash, biometricToken);
    const biometricMapping = await api('POST', `/api/biometric/devices/${createdBiometricDevice.data.device.id}/mappings`, {
      external_employee_id: 'mock-employee-001', user_id: (await api('GET', `/api/users?dept=${tech.id}`, null, 'tech.sup')).data.find((user) => user.username === 'tech.sup').id,
    }, 'owner');
    assert.equal(biometricMapping.status, 201);
    assert.equal((await api('POST', `/api/biometric/devices/${createdBiometricDevice.data.device.id}/mappings`, {
      external_employee_id: 'mock-employee-001', user_id: biometricMapping.data.user_id,
    }, 'owner')).status, 409);
    assert.equal((await api('POST', `/api/biometric/devices/${createdBiometricDevice.data.device.id}/mappings`, {
      external_employee_id: 'mock-employee-002', user_id: biometricMapping.data.user_id,
    }, 'owner')).status, 409);
    assert.equal((await api('POST', `/api/biometric/devices/${createdBiometricDevice.data.device.id}/mappings`, {
      external_employee_id: 'mock-employee-other', user_id: biometricMapping.data.user_id,
    }, 'tech.head')).status, 403);
    process.env.ECMS_BIOMETRIC_ADAPTER = 'mock';
    const deviceAuth = { Authorization: `Bearer ${biometricToken}` };
    const priorVercel = process.env.VERCEL;
    process.env.VERCEL = '1';
    const blockedOnVercel = await api('POST', '/api/biometric/events', {
      synthetic: true, raw_id: 'mock-vercel-001', employee_ref: 'mock-employee-001', action: 'in',
    }, null, deviceAuth);
    assert.equal(blockedOnVercel.status, 503); assert.equal(blockedOnVercel.data.code, 'biometric_adapter_disabled');
    if (priorVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = priorVercel;
    const forbiddenBiometricField = await api('POST', '/api/biometric/events', {
      synthetic: true, raw_id: 'mock-invalid', employee_ref: 'mock-employee-001', action: 'in', fingerprint_template: 'must-not-be-accepted',
    }, null, deviceAuth);
    assert.equal(forbiddenBiometricField.status, 400);
    const biometricInEvent = { synthetic: true, raw_id: 'mock-in-001', employee_ref: 'mock-employee-001', action: 'in' };
    const biometricIn = await api('POST', '/api/biometric/events', biometricInEvent, null, deviceAuth);
    assert.equal(biometricIn.status, 201); assert.equal(biometricIn.data.source, 'biometric');
    const biometricDuplicate = await api('POST', '/api/biometric/events', biometricInEvent, null, deviceAuth);
    assert.equal(biometricDuplicate.status, 200); assert.equal(biometricDuplicate.data.duplicate, true);
    const reusedRawId = await api('POST', '/api/biometric/events', { ...biometricInEvent, action: 'out' }, null, deviceAuth);
    assert.equal(reusedRawId.status, 409); assert.equal(reusedRawId.data.code, 'biometric_raw_id_conflict');
    const biometricOut = await api('POST', '/api/biometric/events', {
      synthetic: true, raw_id: 'mock-out-001', employee_ref: 'mock-employee-001', action: 'out',
    }, null, deviceAuth);
    assert.equal(biometricOut.status, 200); assert.equal(biometricOut.data.source, 'biometric');
    const biometricAttendance = await api('GET', `/api/attendance?dept=${tech.id}`, null, 'tech.sup');
    const biometricRow = biometricAttendance.data.rows.find((row) => row.user_id === biometricMapping.data.user_id);
    assert.equal(biometricRow.clock_in_source, 'biometric'); assert.equal(biometricRow.clock_out_source, 'biometric');
    assert.equal((await api('POST', `/api/biometric/devices/${createdBiometricDevice.data.device.id}/revoke`, {}, 'owner')).status, 200);
    assert.equal((await api('POST', '/api/biometric/events', biometricInEvent, null, deviceAuth)).status, 401);
    process.env.ECMS_BIOMETRIC_ADAPTER = '';
    ok('default-off synthetic biometric ingestion, admin-only mapping, hashed device tokens, idempotent raw IDs and attendance source');
    let notificationStatus = await api('GET', '/api/notifications/status', null, 'owner');
    assert.equal(notificationStatus.status, 200);
    assert.equal(notificationStatus.data.enabled, false);
    assert.equal(notificationStatus.data.settings_enabled, false);
    assert.equal(notificationStatus.data.configured, false);
    const notificationAdapter = require('../server/notification-adapter');
    process.env.ECMS_NOTIFICATION_ADAPTER = 'mock';
    assert.equal(notificationAdapter.getAdapter().name, 'mock');
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    assert.equal(notificationAdapter.getAdapter(), null);
    process.env.NODE_ENV = originalNodeEnv;
    const priorNotificationVercel = process.env.VERCEL;
    process.env.VERCEL = '1';
    assert.equal(notificationAdapter.getAdapter(), null);
    if (priorNotificationVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = priorNotificationVercel;
    process.env.ECMS_NOTIFICATION_ADAPTER = '';
    assert.equal((await api('GET', '/api/notifications/templates', null, 'auditor')).status, 403);
    assert.equal((await api('GET', '/api/notifications/consents', null, 'tech.head')).status, 403);
    assert.equal((await api('PUT', '/api/notifications/settings', { enabled: true }, 'tech.head')).status, 403);
    const unavailableNotifications = await api('PUT', '/api/notifications/settings', { enabled: true }, 'owner');
    assert.equal(unavailableNotifications.status, 503);
    assert.equal(unavailableNotifications.data.code, 'notification_adapter_unavailable');
    const notificationOwnerId = (await db.prepare("SELECT id FROM users WHERE username='owner'").get()).id;
    const priorEmployeePhone = (await db.prepare('SELECT phone FROM users WHERE id=?').get(elec.id)).phone;
    const notificationPhone = '+15550001111';
    await db.prepare('UPDATE users SET phone=? WHERE id=?').run(notificationPhone, elec.id);
    process.env.ECMS_NOTIFICATION_ADAPTER = 'mock';
    assert.equal((await api('PUT', '/api/notifications/settings', { enabled: true }, 'owner')).status, 200);
    assert.equal((await api('GET', '/api/notifications/templates', null, 'owner')).data.length, 2);
    assert.equal((await api('GET', '/api/notifications/recipients', null, 'tech.head')).status, 403);
    assert.equal((await api('PUT', '/api/notifications/templates/test_notice/en', {
      title: 'Invalid {{last_name}}', body: 'Hello {{first_name}}',
    }, 'owner')).status, 400);
    const updatedNotificationTemplate = await api('PUT', '/api/notifications/templates/test_notice/en', {
      title: 'Test notice for {{first_name}}', body: 'Synthetic message for {{first_name}}.',
    }, 'owner');
    assert.equal(updatedNotificationTemplate.status, 200);
    assert.equal(updatedNotificationTemplate.data.version, 2);
    assert.equal((await api('PUT', `/api/notifications/consents/${elec.id}/sms`, {
      contact: notificationPhone, opted_in: true,
    }, 'owner')).status, 200);
    const notificationRequest = {
      recipient_id: elec.id, channel: 'sms', language: 'en',
      idempotency_key: 'notification-smoke-idempotency-001',
    };
    const mockNotice = await api('POST', '/api/notifications/test', notificationRequest, 'owner');
    assert.equal(mockNotice.status, 201);
    assert.equal(mockNotice.data.outbox.status, 'delivered');
    const duplicateNotice = await api('POST', '/api/notifications/test', notificationRequest, 'owner');
    assert.equal(duplicateNotice.status, 200);
    assert.equal(duplicateNotice.data.duplicate, true);
    assert.equal((await api('POST', '/api/notifications/test', {
      ...notificationRequest, idempotency_key: 'notification-smoke-idempotency-002',
    }, 'tech.head')).status, 403);
    assert.equal((await api('GET', '/api/notifications/consents', null, 'auditor')).status, 403);
    const auditorOutbox = await api('GET', '/api/notifications/outbox?limit=50', null, 'auditor');
    assert.equal(auditorOutbox.status, 200);
    assert(auditorOutbox.data.rows.length > 0);
    assert.equal(auditorOutbox.data.rows[0].recipient_id, undefined);
    assert.equal(auditorOutbox.data.rows[0].full_name, undefined);
    assert.equal(auditorOutbox.data.rows[0].id, undefined);
    assert.equal(auditorOutbox.data.rows[0].contact, undefined);
    assert.equal((await api('GET', '/api/notifications/outbox?limit=50', null, 'tech.head')).status, 403);
    assert.equal((await api('PUT', `/api/notifications/consents/${elec.id}/whatsapp`, {
      contact: notificationPhone, opted_in: true,
    }, 'owner')).status, 200);
    const notifications = require('../server/notifications');
    const retryNotice = await notifications.queueTestNotice({
      recipientId: elec.id, channel: 'whatsapp', language: 'en',
      idempotencyKey: 'notification-smoke-retry-001', actorId: notificationOwnerId,
    });
    let fakeTime = Date.now();
    const failingMock = { send: async () => { throw Object.assign(new Error('synthetic failure'), { code: 'synthetic_failure' }); } };
    let retriedRow;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      retriedRow = await notifications.processOutboxItem(retryNotice.row.id, failingMock, () => new Date(fakeTime));
      if (attempt < 4) fakeTime = Date.parse(retriedRow.next_attempt_at);
    }
    assert.equal(retriedRow.status, 'dead');
    assert.equal(retriedRow.attempts, 5);
    const manuallyRetried = await api('POST', `/api/notifications/outbox/${retryNotice.row.id}/retry`, {}, 'owner');
    assert.equal(manuallyRetried.status, 200);
    assert.equal(manuallyRetried.data.status, 'delivered');
    assert.equal(manuallyRetried.data.attempts, 1);
    assert.equal((await api('POST', `/api/notifications/outbox/${retryNotice.row.id}/retry`, {}, 'owner')).status, 409);
    assert.equal((await api('POST', `/api/notifications/outbox/${retryNotice.row.id}/retry`, {}, 'tech.head')).status, 403);
    const hourlyLimit = await api('POST', '/api/notifications/test', {
      ...notificationRequest, idempotency_key: 'notification-smoke-idempotency-004',
    }, 'owner');
    assert.equal(hourlyLimit.status, 429);
    const notificationSupervisor = (await db.prepare("SELECT id,phone FROM users WHERE username='tech.sup'").get());
    const supervisorPhone = '+15550002222';
    await db.prepare('UPDATE users SET phone=? WHERE id=?').run(supervisorPhone, notificationSupervisor.id);
    assert.equal((await api('PUT', `/api/notifications/consents/${notificationSupervisor.id}/sms`, {
      contact: supervisorPhone, opted_in: true,
    }, 'owner')).status, 200);
    const dailyWindow = `global:${new Date().toISOString().slice(0, 10)}`;
    const priorDailyLimit = await db.prepare('SELECT count,updated_at FROM notification_rate_limits WHERE window_key=?').get(dailyWindow);
    const dailyUpdatedAt = new Date().toISOString();
    await db.prepare(`INSERT INTO notification_rate_limits(window_key,count,updated_at) VALUES(?,20,?)
      ON CONFLICT(window_key) DO UPDATE SET count=excluded.count,updated_at=excluded.updated_at`)
      .run(dailyWindow, dailyUpdatedAt);
    const dailyLimit = await api('POST', '/api/notifications/test', {
      recipient_id: notificationSupervisor.id, channel: 'sms', language: 'en',
      idempotency_key: 'notification-smoke-daily-limit-001',
    }, 'owner');
    assert.equal(dailyLimit.status, 429);
    if (priorDailyLimit) {
      await db.prepare('UPDATE notification_rate_limits SET count=?,updated_at=? WHERE window_key=?')
        .run(priorDailyLimit.count, priorDailyLimit.updated_at, dailyWindow);
    } else {
      await db.prepare('DELETE FROM notification_rate_limits WHERE window_key=?').run(dailyWindow);
    }
    await db.prepare('UPDATE users SET phone=? WHERE id=?').run(notificationSupervisor.phone, notificationSupervisor.id);
    assert.equal((await api('PUT', `/api/notifications/consents/${elec.id}/sms`, {
      contact: notificationPhone, opted_in: false,
    }, 'owner')).status, 200);
    const optedOutNotice = await api('POST', '/api/notifications/test', {
      ...notificationRequest, idempotency_key: 'notification-smoke-idempotency-003',
    }, 'owner');
    assert.equal(optedOutNotice.status, 409);
    assert.equal((await api('PUT', '/api/notifications/settings', { enabled: false }, 'owner')).status, 200);
    process.env.ECMS_NOTIFICATION_ADAPTER = '';
    await db.prepare('UPDATE users SET phone=? WHERE id=?').run(priorEmployeePhone, elec.id);
    ok('default-off mock notifications, owner-only settings/consent/templates/send/retry, auditor redaction, idempotency and retry/dead-letter handling');
    r = await api('POST', '/api/shifts', { department_id: tech.id, name: 'Day shift', starts_at: '08:00', ends_at: '16:00' }, 'tech.sup');
    assert.equal(r.status, 201); const shiftId = r.data.id;
    r = await api('POST', '/api/roster', { user_id: elec.id, shift_id: shiftId, shift_date: '2026-12-05', post: 'Gate A', note: 'Main entrance' }, 'tech.sup');
    assert.equal(r.status, 201); assert.equal(r.data.post, 'Gate A');
    assert.equal((await api('POST', '/api/roster', { user_id: elec.id, shift_id: shiftId, shift_date: '2026-12-05', post: 'Gate B' }, 'tech.sup')).status, 409);
    assert.equal((await api('GET', '/api/roster?dept=' + tech.id + '&date=2026-99-99', null, 'tech.sup')).status, 400);
    assert.equal((await api('POST', '/api/shifts', { department_id: tech.id, name: 'No access', starts_at: '09:00', ends_at: '17:00' }, 'tech.elec')).status, 403);
    assert.equal((await api('GET', '/api/roster?dept=' + tech.id + '&date=2026-12-05', null, 'tech.elec')).data.rows[0].post, 'Gate A');
    ok('shift creation, post assignment, duplicate protection and department scope');
    r = await api('POST', '/api/leave', { leave_type: 'annual', starts_on: '2026-12-10', ends_on: '2026-12-12', reason: 'Family visit' }, 'tech.elec');
    assert.equal(r.status, 201); const leaveId = r.data.id;
    const overlapLeave = await api('POST', '/api/leave', { leave_type: 'sick', starts_on: '2026-12-12', ends_on: '2026-12-13', reason: 'Follow-up' }, 'tech.elec');
    assert.equal(overlapLeave.status, 409);
    assert((await api('GET', `/api/leave?dept=${tech.id}`, null, 'tech.elec')).data.rows.every((row) => row.user_id === elec.id));
    assert((await api('GET', `/api/leave?dept=${tech.id}`, null, 'tech.sup')).data.rows.some((row) => row.id === leaveId));
    assert.equal((await api('POST', `/api/leave/${leaveId}/decision`, { decision: 'approved' }, 'tech.elec')).status, 403);
    assert.equal((await api('POST', `/api/leave/${leaveId}/decision`, { decision: 'approved' }, 'tech.sup')).status, 200);
    r = await api('POST', '/api/leave', { leave_type: 'sick', starts_on: '2026-12-20', ends_on: '2026-12-20', reason: 'Clinic appointment' }, 'tech.plumb');
    assert.equal(r.status, 201);
    assert.equal((await api('POST', `/api/leave/${r.data.id}/decision`, { decision: 'rejected' }, 'tech.sup')).status, 400);
    assert.equal((await api('POST', `/api/leave/${r.data.id}/decision`, { decision: 'rejected', note: 'Insufficient coverage' }, 'tech.sup')).status, 200);
    r = await api('POST', '/api/leave', { leave_type: 'personal', starts_on: '2026-12-24', ends_on: '2026-12-24', reason: 'Personal matter' }, 'tech.elec');
    assert.equal(r.status, 201);
    assert.equal((await api('POST', `/api/leave/${r.data.id}/cancel`, null, 'tech.plumb')).status, 403);
    assert.equal((await api('POST', `/api/leave/${r.data.id}/cancel`, null, 'tech.elec')).status, 200);
    const supLeave = await api('POST', '/api/leave', { leave_type: 'other', starts_on: '2026-12-28', ends_on: '2026-12-28', reason: 'Personal matter' }, 'tech.sup');
    assert.equal(supLeave.status, 201);
    assert.equal((await api('POST', `/api/leave/${supLeave.data.id}/decision`, { decision: 'approved' }, 'tech.sup')).status, 403);
    assert.equal((await api('POST', `/api/leave/${supLeave.data.id}/cancel`, null, 'tech.sup')).status, 200);
    assert.equal((await api('GET', `/api/leave?dept=${tech.id}`, null, 'ssr.op1')).status, 403);
    assert.equal((await api('POST', '/api/leave', { leave_type: 'other', starts_on: '2026-12-25', ends_on: '2026-12-25', reason: 'x' }, 'auditor')).status, 403);
    ok('leave requests, overlap protection, department approvals, rejection notes and pending cancellation');
    r = await api('POST', '/api/tasks', { title: 'Auditor task creation denied' }, 'auditor');
    assert.equal(r.status, 403);
    assert.equal(r.data.error, 'Auditors have read-only access');
    r = await api('POST', '/api/tasks', { title: 'Staff self-task remains supported' }, 'clerk1');
    assert.equal(r.status, 201);
    ok('auditors cannot create tasks while staff self-task creation remains supported');
    r = await api('POST', '/api/tasks', { title: 'Replace breaker', department_id: tech.id, assignee_id: elec.id, custom: {} }, 'tech.sup');
    assert.equal(r.status, 400); assert(/Job Card No/.test(r.data.error), r.data.error); ok('required custom field enforced');
    r = await api('POST', '/api/tasks', { title: 'Replace breaker', department_id: tech.id, assignee_id: elec.id, priority: 'urgent', custom: { job_card_no: 'JC-77', location: 'Block B' } }, 'tech.sup');
    assert.equal(r.status, 201); const taskId = r.data.id; assert.equal(r.data.custom.job_card_no, 'JC-77'); ok('task created with custom fields');
    const auditorAssignmentTarget = await db.prepare("SELECT id,department_id FROM users WHERE username='auditor'").get();
    await db.prepare('UPDATE users SET department_id=? WHERE id=?').run(tech.id, auditorAssignmentTarget.id);
    r = await api('POST', '/api/tasks', {
      title: 'Auditor assignment denied', department_id: tech.id, assignee_id: auditorAssignmentTarget.id,
      custom: { job_card_no: 'JC-AUD-2', location: 'Block B' },
    }, 'tech.sup');
    assert.equal(r.status, 400);
    assert.equal(r.data.error, 'Auditors cannot be assigned tasks');
    r = await api('PUT', `/api/tasks/${taskId}`, { assignee_id: auditorAssignmentTarget.id }, 'tech.sup');
    assert.equal(r.status, 400);
    assert.equal(r.data.error, 'Auditors cannot be assigned tasks');
    assert.equal((await db.prepare('SELECT assignee_id FROM tasks WHERE id=?').get(taskId)).assignee_id, elec.id);
    await db.prepare('UPDATE users SET department_id=? WHERE id=?').run(auditorAssignmentTarget.department_id, auditorAssignmentTarget.id);
    const plumber = await db.prepare("SELECT id FROM users WHERE username='tech.plumb'").get();
    r = await api('PUT', `/api/tasks/${taskId}`, { assignee_id: plumber.id }, 'tech.sup');
    assert.equal(r.status, 200);
    r = await api('PUT', `/api/tasks/${taskId}`, { assignee_id: elec.id }, 'tech.sup');
    assert.equal(r.status, 200);
    ok('auditors cannot be assigned or reassigned tasks; valid staff assignment remains supported');
    const proofData = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jxioAAAAASUVORK5CYII=';
    r = await api('POST', `/api/tasks/${taskId}/proof`, { mime: 'image/png', dataUrl: proofData }, 'tech.sup');
    assert.equal(r.status, 201); const proofId = r.data.id;
    const auditorUser = await db.prepare("SELECT id,department_id FROM users WHERE username='auditor'").get();
    await db.prepare('UPDATE users SET department_id=? WHERE id=?').run(tech.id, auditorUser.id);
    const auditorTaskCreatedAt = new Date().toISOString();
    const auditorTaskInfo = await db.prepare(`INSERT INTO tasks
      (title,department_id,assigner_id,assignee_id,priority,custom,created_at,updated_at)
      VALUES (?,?,?,?, 'normal','{}',?,?)`).run(
      'Auditor assigned-task authorization check', tech.id,
      (await db.prepare("SELECT id FROM users WHERE username='tech.sup'").get()).id,
      auditorUser.id, auditorTaskCreatedAt, auditorTaskCreatedAt,
    );
    const auditorActionKey = 'auditor-task-action-replay-001';
    await db.prepare('INSERT INTO mutation_receipts (id,user_id,response,created_at) VALUES (?,?,?,?)')
      .run(auditorActionKey, auditorUser.id, JSON.stringify({ status: 200, body: { status: 'done' } }), new Date().toISOString());
    r = await api('POST', `/api/tasks/${auditorTaskInfo.lastInsertRowid}/action`, { action: 'start' }, 'auditor', { 'Idempotency-Key': auditorActionKey });
    assert.equal(r.status, 403);
    assert.equal(r.data.error, 'Auditors have read-only access');
    assert.equal((await db.prepare('SELECT status FROM tasks WHERE id=?').get(auditorTaskInfo.lastInsertRowid)).status, 'not_started');
    await db.prepare('UPDATE users SET department_id=? WHERE id=?').run(auditorUser.department_id, auditorUser.id);
    ok('auditors cannot act on assigned tasks while manager assignment remains supported');
    let proofResponse = await fetch(base + `/api/tasks/${taskId}/proof/${proofId}`, { headers: { Authorization: 'Bearer ' + tokens['tech.elec'] } });
    assert.equal(proofResponse.status, 200); assert.match(proofResponse.headers.get('content-type'), /image\/png/);
    assert.equal((await api('GET', `/api/tasks/${taskId}/proof/${proofId}`, null, 'auditor')).status, 403);
    assert.equal((await api('GET', `/api/tasks/${taskId}/proof/${proofId}`, null, 'ssr.op1')).status, 403);
    assert.equal((await api('POST', `/api/tasks/${taskId}/proof`, { mime: 'image/png', dataUrl: 'data:image/png;base64,Zm9v' }, 'tech.elec')).status, 400);
    r = await api('GET', `/api/tasks/${taskId}`, null, 'tech.elec');
    assert(r.data.events.some((event) => event.type === 'photo_proof' && event.note === `photo-proof:${proofId}`));
    ok('task photo proof upload, private retrieval, MIME validation and timeline event');
    await new Promise((x) => setTimeout(x, 200)); assert(events.length >= 1); ok('socket task:update received');

    // task lifecycle
    assert.equal((await api('POST', `/api/tasks/${taskId}/action`, { action: 'start' }, 'ssr.op1')).status, 403); ok('other department cannot act on task');
    r = await api('POST', `/api/tasks/${taskId}/action`, { action: 'start' }, 'tech.elec'); assert.equal(r.data.status, 'in_progress'); ok('start');
    const actionKey = 'offline-task-replay-smoke-001';
    const firstAction = await api('POST', '/api/tasks/' + taskId + '/action', { action: 'start' }, 'tech.elec', { 'Idempotency-Key': actionKey });
    const replayAction = await api('POST', '/api/tasks/' + taskId + '/action', { action: 'start' }, 'tech.elec', { 'Idempotency-Key': actionKey });
    assert.equal(firstAction.status, 200); assert.deepEqual(replayAction.data, firstAction.data);
    let replayCheck = await api('GET', '/api/tasks/' + taskId, null, 'tech.elec');
    assert.equal(replayCheck.data.events.filter((event) => event.type === 'start').length, 2); ok('task action replay is idempotent');
    r = await api('POST', `/api/tasks/${taskId}/action`, { action: 'progress', progress: 55 }, 'tech.elec'); assert.equal(r.data.progress, 55); ok('progress 55%');
    assert.equal((await api('POST', `/api/tasks/${taskId}/action`, { action: 'block' }, 'tech.elec')).status, 400); ok('block requires reason');
    r = await api('POST', `/api/tasks/${taskId}/action`, { action: 'block', note: 'Need breaker from store' }, 'tech.elec'); assert.equal(r.data.status, 'blocked'); ok('blocked with reason');
    r = await api('POST', `/api/tasks/${taskId}/action`, { action: 'start' }, 'tech.elec'); assert.equal(r.data.status, 'in_progress');
    r = await api('POST', `/api/tasks/${taskId}/action`, { action: 'done' }, 'tech.elec'); assert.equal(r.data.status, 'review'); ok('worker "done" goes to review');
    r = await api('POST', `/api/tasks/${taskId}/action`, { action: 'done' }, 'tech.sup'); assert.equal(r.data.status, 'done'); ok('supervisor closes task');
    r = await api('GET', `/api/tasks/${taskId}`, null, 'tech.sup'); assert(r.data.events.length >= 6); ok('event timeline recorded (' + r.data.events.length + ' events)');
    assert(r.data.events.some((event) => event.type === 'done' && event.user_name === 'Imran (Technical Supervisor)')); ok('supervisor action on worker task is attributed to supervisor');

    // live board
    r = await api('GET', `/api/live?dept=${tech.id}`, null, 'tech.sup'); assert(r.data.people.length >= 3); ok('live board');
    r = await api('GET', `/api/users/${elec.id}/timeline`, null, 'tech.sup'); assert(r.data.events.length >= 1); ok('employee timeline');

    // chat
    const chans = (await api('GET', '/api/channels', null, 'tech.sup')).data;
    const board = chans.find((c) => c.department_id === tech.id);
    assert.equal(chans.some((c) => c.department_id === ssr.id), false); ok('channels scoped to department');
    const voiceKey = 'voice-note-replay-smoke-001';
    const voiceData = 'data:audio/webm;base64,GkXfo4Q=';
    const voiceFirst = await api('POST', `/api/channels/${board.id}/voice-notes`, { mime: 'audio/webm', dataUrl: voiceData }, 'tech.elec', { 'Idempotency-Key': voiceKey });
    const voiceReplay = await api('POST', `/api/channels/${board.id}/voice-notes`, { mime: 'audio/webm', dataUrl: voiceData }, 'tech.elec', { 'Idempotency-Key': voiceKey });
    const assertVoiceKeyHidden = (message, source) => assert.equal(
      Object.prototype.hasOwnProperty.call(message, 'voice_storage_key'),
      false,
      `${source} exposed the internal voice storage key`,
    );
    assertVoiceKeyHidden(voiceFirst.data, 'voice-note send');
    assertVoiceKeyHidden(voiceReplay.data, 'idempotent send replay');
    assert.equal(voiceFirst.status, 201); assert.equal(voiceReplay.data.id, voiceFirst.data.id);
    const voiceClientId = 'c0d98a92-97c3-4f69-83be-44c113d61b09';
    const voiceByClient = await api('POST', `/api/channels/${board.id}/voice-notes`, { mime: 'audio/webm', dataUrl: voiceData, client_id: voiceClientId, client_created_at: '2020-01-01T00:00:00.000Z' }, 'tech.elec');
    const voiceByClientReplay = await api('POST', `/api/channels/${board.id}/voice-notes`, { mime: 'audio/webm', dataUrl: voiceData, client_id: voiceClientId }, 'tech.elec');
    const voiceByClientConflict = await api('POST', `/api/channels/${board.id}/voice-notes`, { mime: 'audio/webm', dataUrl: 'data:audio/webm;base64,GkXfo5Q=', client_id: voiceClientId }, 'tech.elec');
    assert.equal(voiceByClient.status, 201); assert.equal(voiceByClientReplay.status, 200);
    assert.equal(voiceByClientReplay.data.id, voiceByClient.data.id); assert.equal(voiceByClientConflict.status, 409);
    assertVoiceKeyHidden(voiceByClient.data, 'offline voice-note send');
    assertVoiceKeyHidden(voiceByClientReplay.data, 'offline voice-note replay');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert(messageEvents.some((message) => message.id === voiceFirst.data.id), 'voice-note realtime event was not emitted');
    for (const message of messageEvents) assertVoiceKeyHidden(message, 'realtime message event');
    const voiceList = await api('GET', `/api/channels/${board.id}/messages`, null, 'tech.elec');
    assertVoiceKeyHidden(voiceList.data.find((message) => message.id === voiceFirst.data.id), 'message list');
    const voicePage = await api('GET', `/api/channels/${board.id}/messages?after=${Number(voiceFirst.data.id) - 1}`, null, 'tech.elec');
    assertVoiceKeyHidden(voicePage.data.rows.find((message) => message.id === voiceFirst.data.id), 'message history page');
    const voiceId = voiceFirst.data.body.slice('voice-note:'.length);
    let voiceResponse = await fetch(base + `/api/channels/${board.id}/voice-notes/${voiceId}`, { headers: { Authorization: 'Bearer ' + tokens['tech.elec'] } });
    assert.equal(voiceResponse.status, 200); assert.match(voiceResponse.headers.get('content-type'), /audio\/webm/);
    assert.equal((await api('GET', `/api/channels/${board.id}/voice-notes/${voiceId}`, null, 'ssr.op1')).status, 403);
    assert.equal((await api('POST', `/api/channels/${board.id}/voice-notes`, { mime: 'audio/webm', dataUrl: 'data:audio/webm;base64,Zm9v' }, 'tech.elec')).status, 400);
    const legacyVoiceId = crypto.randomUUID();
    const legacyVoice = Buffer.from('GkXfo4Q=', 'base64');
    await fs.promises.writeFile(path.join(proofDir, `voice-${legacyVoiceId}.webm`), legacyVoice);
    const legacyVoiceMessage = await db.prepare(`INSERT INTO messages
      (channel_id,user_id,kind,body,voice_storage_key,created_at)
      VALUES (?,?, 'discussion', ?, NULL, ?)`).run(
      board.id,
      (await db.prepare("SELECT id FROM users WHERE username='tech.elec'").get()).id,
      `voice-note:${legacyVoiceId}`,
      new Date().toISOString(),
    );
    assert(legacyVoiceMessage.lastInsertRowid);
    const legacyVoiceResponse = await fetch(base + `/api/channels/${board.id}/voice-notes/${legacyVoiceId}`, {
      headers: { Authorization: `Bearer ${tokens['tech.elec']}` },
    });
    assert.equal(legacyVoiceResponse.status, 200);
    assert.equal(Buffer.from(await legacyVoiceResponse.arrayBuffer()).toString('base64'), 'GkXfo4Q=');
    ok('voice note upload, private department-scoped playback and idempotent replay');
    await require('./chat-attachments.test').run({ base, tokens, api, db, proofId, voiceId });
    ok('chat attachment signatures, scanner fail-closed, quota, private authorization and legacy media isolation');
    const originalMediaEnv = {
      VERCEL: process.env.VERCEL,
      ECMS_TEST_VOICE_STORAGE: process.env.ECMS_TEST_VOICE_STORAGE,
      ECMS_TEST_VOICE_HEALTH_FAIL: process.env.ECMS_TEST_VOICE_HEALTH_FAIL,
    };
    const voiceStorage = require('../server/voice-note-storage');
    delete process.env.VERCEL;
    process.env.ECMS_TEST_VOICE_STORAGE = '';
    delete process.env.ECMS_TEST_VOICE_HEALTH_FAIL;
    voiceStorage.resetHealthCache();
    const localMediaCapability = await api('GET', '/api/chat/attachments/capability', null, 'tech.head');
    assert.equal(localMediaCapability.data.voiceNotesEnabled, true, 'writable non-Vercel media storage enables voice notes');
    assert.equal(localMediaCapability.data.voiceNotesReason, null);
    process.env.VERCEL = '1';
    process.env.ECMS_TEST_VOICE_STORAGE = 'memory';
    voiceStorage.resetHealthCache();
    try {
      const remoteCapability = await api('GET', '/api/chat/attachments/capability', null, 'tech.head');
      assert.equal(remoteCapability.status, 200);
      assert.equal(remoteCapability.data.voiceNotesEnabled, true);
      assert.equal(remoteCapability.data.attachmentsEnabled, false);
      assert.equal(remoteCapability.data.reason, 'storage_not_durable');
      const remoteVoice = await api('POST', `/api/channels/${board.id}/voice-notes`, {
        mime: 'audio/webm', dataUrl: voiceData, client_id: crypto.randomUUID(),
      }, 'tech.elec');
      assert.equal(remoteVoice.status, 201, remoteVoice.data.error);
      const remoteVoiceId = remoteVoice.data.body.slice('voice-note:'.length);
      assertVoiceKeyHidden(remoteVoice.data, 'remote voice-note response');
      const remoteStorageKey = (await db.prepare('SELECT voice_storage_key FROM messages WHERE body=?')
        .get(remoteVoice.data.body)).voice_storage_key;
      assert.match(remoteStorageKey, /^supabase\//);
      const remotePlayback = await fetch(base + `/api/channels/${board.id}/voice-notes/${remoteVoiceId}`, {
        headers: { Authorization: `Bearer ${tokens['tech.elec']}` },
      });
      assert.equal(remotePlayback.status, 200);
      assert.equal(Buffer.from(await remotePlayback.arrayBuffer()).toString('base64'), 'GkXfo4Q=');
      assert.equal((await api('GET', `/api/channels/${board.id}/voice-notes/${remoteVoiceId}`, null, 'ssr.op1')).status, 403);
      assert.equal((await api('POST', `/api/channels/${board.id}/voice-notes`, {
        mime: 'audio/webm', dataUrl: voiceData,
      }, 'auditor')).status, 403);
      const remoteMessages = await api('GET', `/api/channels/${board.id}/messages`, null, 'tech.elec');
      assert(remoteMessages.data.every((message) => !Object.prototype.hasOwnProperty.call(message, 'voice_storage_key')));

      const deleteKey = `supabase/${crypto.randomUUID()}.webm`;
      await voiceStorage.put(deleteKey, Buffer.from('fake voice object'));
      assert.equal((await voiceStorage.get(deleteKey)).toString(), 'fake voice object');
      await voiceStorage.remove(deleteKey);
      await assert.rejects(() => voiceStorage.get(deleteKey), { status: 404 });

      const allowedMimeTypes = ['audio/webm', 'audio/mp4'];
      const mimeValuesSeenByFakeBucket = [];
      const strictFakeBucket = {
        objects: new Map(),
        async put(key, bytes, contentType) {
          if (!allowedMimeTypes.includes(contentType)) {
            throw Object.assign(new Error('Bucket rejects non-exact Content-Type values'), { status: 415 });
          }
          mimeValuesSeenByFakeBucket.push(contentType);
          this.objects.set(key, Buffer.from(bytes));
        },
        async get(key) {
          if (!this.objects.has(key)) throw Object.assign(new Error('Voice note not found'), { status: 404 });
          return Buffer.from(this.objects.get(key));
        },
        async delete(key) { this.objects.delete(key); },
        async health() { return { available: true, reason: null }; },
      };
      voiceStorage.injectBackendForTests(strictFakeBucket);
      try {
        await voiceStorage.put(`supabase/${crypto.randomUUID()}.webm`, legacyVoice, 'audio/webm;codecs=opus');
        await voiceStorage.put(`supabase/${crypto.randomUUID()}.m4a`, legacyVoice, 'audio/mp4;codecs=mp4a.40.2');
        assert.deepEqual(mimeValuesSeenByFakeBucket, ['audio/webm', 'audio/mp4']);
        await assert.rejects(
          () => voiceStorage.put(`supabase/${crypto.randomUUID()}.webm`, legacyVoice, 'audio/mp4'),
          { status: 400 },
        );
      } finally {
        voiceStorage.injectBackendForTests(null);
      }

      process.env.ECMS_TEST_VOICE_HEALTH_FAIL = '1';
      voiceStorage.resetHealthCache();
      const failedHealth = await api('GET', '/api/chat/attachments/capability', null, 'tech.head');
      assert.equal(failedHealth.data.voiceNotesEnabled, false);
      assert.equal(failedHealth.data.voiceNotesReason, 'storage_unavailable');
      const failedClientId = crypto.randomUUID();
      const unavailableVoice = await api('POST', `/api/channels/${board.id}/voice-notes`, {
        mime: 'audio/webm', dataUrl: voiceData, client_id: failedClientId,
      }, 'tech.elec');
      assert.equal(unavailableVoice.status, 503);
      assert.equal(unavailableVoice.data.code, 'voice_notes_unavailable');
      assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM messages WHERE client_id=?').get(failedClientId)).count, 0);
      assert.equal((await api('POST', `/api/channels/${board.id}/voice-notes`, {
        mime: 'audio/webm', dataUrl: voiceData,
      }, 'ssr.op1')).status, 403, 'unavailable storage does not bypass channel authorization');

      process.env.ECMS_TEST_VOICE_STORAGE = '';
      delete process.env.ECMS_TEST_VOICE_HEALTH_FAIL;
      voiceStorage.resetHealthCache();
      const unconfigured = await api('GET', '/api/chat/attachments/capability', null, 'tech.head');
      assert.equal(unconfigured.data.voiceNotesEnabled, false);
      assert.equal(unconfigured.data.voiceNotesReason, 'storage_not_durable');
      assert.equal(unconfigured.data.voiceNotesDetail, 'storage_not_configured');
      const unavailableForm = new FormData();
      unavailableForm.append('file', new Blob([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jxioAAAAASUVORK5CYII=', 'base64')], {
        type: 'image/png',
      }), 'unavailable.png');
      const unavailableAttachmentResponse = await fetch(`${base}/api/channels/${board.id}/attachments`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokens['tech.elec']}` },
        body: unavailableForm,
      });
      const unavailableAttachment = await unavailableAttachmentResponse.json();
      assert.equal(unavailableAttachmentResponse.status, 503);
      assert.equal(unavailableAttachment.code, 'storage_not_durable');
      assert.equal(unavailableAttachment.error, 'Chat attachments are not available yet.');
    } finally {
      for (const [key, value] of Object.entries(originalMediaEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      voiceStorage.resetHealthCache();
    }
    ok('voice storage remains private through fake Supabase CRUD, health failures, Vercel config checks and preserved authorization');
    const chatBody = 'Offline queue replay smoke check';
    const chatKey = 'offline-chat-replay-smoke-001';
    const firstMessage = await api('POST', '/api/channels/' + board.id + '/messages', { kind: 'discussion', body: chatBody }, 'tech.elec', { 'Idempotency-Key': chatKey });
    const replayMessage = await api('POST', '/api/channels/' + board.id + '/messages', { kind: 'discussion', body: chatBody }, 'tech.elec', { 'Idempotency-Key': chatKey });
    assert.equal(firstMessage.status, 201); assert.equal(replayMessage.data.id, firstMessage.data.id);
    const chatRows = await api('GET', '/api/channels/' + board.id + '/messages', null, 'tech.elec');
    assert.equal(chatRows.data.filter((message) => message.body === chatBody).length, 1); ok('chat message replay is idempotent');
    const stableClientId = 'c0d98a92-97c3-4f69-83be-44c113d61b10';
    const stableMessage = await api('POST', `/api/channels/${board.id}/messages`, {
      kind: 'discussion', body: 'Stable client identity', client_id: stableClientId, client_created_at: '2020-01-01T00:00:00.000Z',
    }, 'tech.elec');
    const stableReplay = await api('POST', `/api/channels/${board.id}/messages`, {
      kind: 'discussion', body: 'Stable client identity', client_id: stableClientId,
    }, 'tech.elec');
    const stableConflict = await api('POST', `/api/channels/${board.id}/messages`, {
      kind: 'discussion', body: 'Different content', client_id: stableClientId,
    }, 'tech.elec');
    assert.equal(stableMessage.status, 201); assert.equal(stableReplay.status, 200);
    assert.equal(stableReplay.data.id, stableMessage.data.id); assert.equal(stableConflict.status, 409);
    assert.equal((await api('POST', `/api/channels/${board.id}/messages`, {
      kind: 'discussion', body: 'Bad client id', client_id: 'not-a-uuid',
    }, 'tech.elec')).status, 400);
    ok('client-id message replay, conflicting-content rejection and legacy clients');
    r = await api('POST', `/api/channels/${board.id}/messages`, { kind: 'notice', body: 'Wear safety gear on site' }, 'tech.sup'); assert.equal(r.status, 201); const noticeId = r.data.id;
    assert.equal((await api('POST', `/api/channels/${board.id}/messages`, { kind: 'notice', body: 'x' }, 'tech.elec')).status, 403); ok('workers cannot post notices');
    const ackKey = 'offline-chat-notice-ack-smoke-001';
    const ackFirst = await api('POST', `/api/messages/${noticeId}/ack`, {}, 'tech.elec', { 'Idempotency-Key': ackKey });
    const ackReplay = await api('POST', `/api/messages/${noticeId}/ack`, {}, 'tech.elec', { 'Idempotency-Key': ackKey });
    const ackAgain = await api('POST', `/api/messages/${noticeId}/ack`, {}, 'tech.elec');
    assert.equal((await api('POST', `/api/messages/${noticeId}/ack`, {}, 'auditor')).status, 403);
    assert.equal(ackFirst.data.acks, 1); assert.equal(ackReplay.data.acks, 1); assert.equal(ackAgain.data.acks, 1);
    ok('notice acknowledgement replay is idempotent');
    const beforeBoundRows = await api('GET', `/api/channels/${board.id}/messages`, null, 'tech.elec');
    const beforeBound = beforeBoundRows.data[beforeBoundRows.data.length - 1].id;
    let cursorStart;
    for (let index = 1; index <= 101; index++) {
      const boundedMessage = await api('POST', `/api/channels/${board.id}/messages`, {
        kind: 'discussion', body: `Bounded page fixture ${index}`,
        client_id: `c0d98a92-97c3-4f69-83be-${index.toString(16).padStart(12, '0')}`,
      }, 'tech.sup');
      assert.equal(boundedMessage.status, 201);
      cursorStart = boundedMessage.data.id;
    }
    const cappedPage = await api('GET', `/api/channels/${board.id}/messages?after=${beforeBound}&limit=1000`, null, 'tech.elec');
    assert.equal(cappedPage.data.rows.length, 100);
    assert.equal(cappedPage.data.has_more, true);
    assert(cappedPage.data.rows.every((message, index, rows) => index === 0 || Number(message.id) > Number(rows[index - 1].id)));
    ok('after-cursor history is ascending and capped at 100 rows');
    const initialCursor = await api('POST', `/api/channels/${board.id}/read-cursor`, { last_read_message_id: cursorStart }, 'tech.elec');
    assert.equal(initialCursor.status, 200);
    assert.equal((await api('POST', `/api/channels/${board.id}/read-cursor`, {
      last_read_message_id: cursorStart,
    }, 'auditor')).status, 403);
    const unreadBase = Number((await api('GET', '/api/channels', null, 'tech.elec')).data.find((channel) => channel.id === board.id).unread_count);
    const missedMessages = [];
    for (let index = 0; index < 3; index++) {
      const missed = await api('POST', `/api/channels/${board.id}/messages`, {
        kind: 'discussion', body: `After cursor ${index + 1}`,
        client_id: `c0d98a92-97c3-4f69-83be-44c113d61b${11 + index}`,
      }, 'tech.sup');
      assert.equal(missed.status, 201); missedMessages.push(missed.data);
    }
    const firstPage = await api('GET', `/api/channels/${board.id}/messages?after=${cursorStart}&limit=2`, null, 'tech.elec');
    assert.deepEqual(firstPage.data.rows.map((message) => message.id), missedMessages.slice(0, 2).map((message) => message.id));
    assert.equal(firstPage.data.has_more, true);
    const secondPage = await api('GET', `/api/channels/${board.id}/messages?after=${firstPage.data.next_cursor}&limit=2`, null, 'tech.elec');
    assert.deepEqual(secondPage.data.rows.map((message) => message.id), [missedMessages[2].id]);
    assert.equal(secondPage.data.has_more, false);
    assert.equal((await api('GET', `/api/channels/${board.id}/messages?after=${cursorStart}`, null, 'ssr.op1')).status, 403);
    const unreadAfter = Number((await api('GET', '/api/channels', null, 'tech.elec')).data.find((channel) => channel.id === board.id).unread_count);
    assert.equal(unreadAfter, unreadBase + 3);
    const advancedCursor = await api('POST', `/api/channels/${board.id}/read-cursor`, {
      last_read_message_id: missedMessages[1].id,
    }, 'tech.elec');
    const backwardCursor = await api('POST', `/api/channels/${board.id}/read-cursor`, {
      last_read_message_id: cursorStart,
    }, 'tech.elec');
    assert.equal(advancedCursor.data.last_read_message_id, missedMessages[1].id);
    assert.equal(backwardCursor.data.last_read_message_id, missedMessages[1].id);
    assert.equal((await api('POST', `/api/channels/${board.id}/read-cursor`, {
      last_read_message_id: missedMessages[2].id,
    }, 'ssr.op1')).status, 403);
    const unreadAfterRead = Number((await api('GET', '/api/channels', null, 'tech.elec')).data.find((channel) => channel.id === board.id).unread_count);
    assert.equal(unreadAfterRead, unreadBase + 1);
    const otherUserChannel = (await api('GET', '/api/channels', null, 'tech.sup')).data.find((channel) => channel.id === board.id);
    assert.equal(Number(otherUserChannel.last_read_message_id), 0);
    ok('after-cursor paging, department authorization, monotonic read state and per-user unread counts');
    r = await api('POST', `/api/channels/${board.id}/messages`, { kind: 'query', body: 'Where is the ladder?' }, 'tech.elec'); const q = r.data;
    r = await api('POST', `/api/messages/${q.id}/to-task`, { assignee_id: elec.id, custom: {} }, 'tech.sup');
    assert.equal(r.status, 201, r.data.error); assert.equal(r.data.source_message_id, q.id); ok('chat message converted to task');
    r = await api('POST', `/api/channels/${board.id}/messages`, { kind: 'task', body: 'Inspect generator room', assignee_id: elec.id }, 'tech.sup');
    assert.equal(r.status, 201); assert(r.data.id || true); ok('task assigned directly from chat');

    // records / SSR
    const rts = (await api('GET', `/api/record-types?dept=${ssr.id}`, null, 'ssr.op1')).data;
    const cam = rts.find((x) => x.code === 'camera'); assert(cam && cam.fields.length >= 5); ok('SSR record types: ' + rts.map((x) => x.code).join(', '));
    r = await api('POST', '/api/records', { record_type_id: cam.id, data: { camera_name: 'Roof', stream_type: 'snapshot', status: 'Online' } }, 'ssr.op1'); assert.equal(r.status, 201, r.data.error); ok('camera record added');
    r = await api('POST', '/api/records', { record_type_id: cam.id, data: { stream_type: 'snapshot' } }, 'ssr.op1'); assert.equal(r.status, 400); ok('record validation (required name)');
    r = await api('POST', '/api/records', { record_type_id: cam.id, data: { camera_name: 'x', stream_type: 'bogus' } }, 'ssr.op1'); assert.equal(r.status, 400); ok('select option validation');
    assert.equal((await api('GET', `/api/records?record_type=${cam.id}`, null, 'tech.elec')).status, 403); ok('records protected across departments');

    // custom record type created by a department head (the "own functionality" feature)
    r = await api('POST', '/api/record-types', { department_id: tech.id, name: 'Smoke Tradesman Job Card', icon: '🧰' }, 'tech.head'); assert.equal(r.status, 201); const rtId = r.data.id;
    for (const f of [['Tradesman Name', 'text', true], ['Trade', 'select', false, 'Welder,Painter,Mason'], ['Hours', 'number']])
      assert.equal((await api('POST', '/api/fields', { department_id: tech.id, scope: 'record', record_type_id: rtId, label: f[0], type: f[1], required: !!f[2], options: f[3] }, 'tech.head')).status, 201);
    const photoField = await api('POST', '/api/fields', {
      department_id: tech.id, scope: 'record', record_type_id: rtId, key: 'photo_attachment',
      label: 'Photo attachment', type: 'photo',
    }, 'tech.head');
    const fileField = await api('POST', '/api/fields', {
      department_id: tech.id, scope: 'record', record_type_id: rtId, key: 'supporting_file',
      label: 'Supporting file', type: 'file',
    }, 'tech.head');
    const taskPhotoField = await api('POST', '/api/fields', {
      department_id: tech.id, scope: 'task', key: 'task_photo', label: 'Task photo', type: 'photo',
    }, 'tech.head');
    const employeeFileField = await api('POST', '/api/fields', {
      department_id: tech.id, scope: 'employee', key: 'employee_document', label: 'Employee document', type: 'file',
    }, 'tech.head');
    assert.equal(photoField.status, 201);
    assert.equal(fileField.status, 201);
    assert.equal(taskPhotoField.status, 201);
    assert.equal(employeeFileField.status, 201);
    r = await api('POST', '/api/records', { record_type_id: rtId, data: { tradesman_name: 'Ali', trade: 'Welder', hours: '6.5' } }, 'tech.sup'); assert.equal(r.status, 201); assert.equal(r.data.data.hours, 6.5); ok('department-defined record type + fields + record');
    const photoDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l3sAAAAASUVORK5CYII=';
    const fileCapability = await api('GET', '/api/field-files/capability', null, 'tech.sup');
    assert.deepEqual(fileCapability.data, { available: true, reason: null });
    const localUpload = await api('POST', '/api/field-files', {
      data_url: photoDataUrl, name: '../gate-photo.png', scope: 'record', department_id: tech.id,
      record_type_id: rtId, field_id: photoField.data.id,
    }, 'tech.sup');
    assert.equal(localUpload.status, 201, localUpload.data.error);
    assert.equal(localUpload.data.scanned, false);
    assert.equal(Object.hasOwn(localUpload.data, 'storage_key'), false);
    const localFile = await db.prepare('SELECT * FROM custom_field_files WHERE id=?').get(localUpload.data.file_id);
    assert(localFile.storage_key.startsWith('local/'));
    assert.equal(localFile.original_name, '_gate-photo.png');
    assert.equal((await api('GET', `/api/field-files/${localUpload.data.file_id}`, null, 'tech.sup')).status, 404);
    const fileRecordEventPromise = new Promise((resolve) => {
      const listener = (event) => {
        if (event.record_type_id !== rtId) return;
        sock.off('record:change', listener);
        resolve(event);
      };
      sock.on('record:change', listener);
    });
    const savedFileRecord = await api('POST', '/api/records', {
      record_type_id: rtId, data: { tradesman_name: 'File owner', photo_attachment: localUpload.data.file_id },
    }, 'tech.sup');
    const fileRecordEvent = await fileRecordEventPromise;
    assert.equal(savedFileRecord.status, 201, savedFileRecord.data.error);
    assert.equal(savedFileRecord.data.data.photo_attachment, localUpload.data.file_id);
    assert.equal(JSON.stringify(savedFileRecord.data).includes(localFile.storage_key), false);
    const listWithFile = await api('GET', `/api/records?record_type=${rtId}`, null, 'tech.sup');
    assert.equal(JSON.stringify(listWithFile.data).includes(localFile.storage_key), false);
    const detailWithFile = await api('GET', `/api/records/${savedFileRecord.data.id}`, null, 'tech.sup');
    assert.equal(JSON.stringify(detailWithFile.data).includes(localFile.storage_key), false);
    const searchWithFile = await api('GET', `/api/records?record_type=${rtId}&q=File%20owner`, null, 'tech.sup');
    assert.equal(JSON.stringify(searchWithFile.data).includes(localFile.storage_key), false);
    const exportWithFile = await fetch(`${base}/api/records/export?record_type=${rtId}`, {
      headers: { Authorization: `Bearer ${tokens['tech.sup']}` },
    });
    assert.equal(exportWithFile.status, 200);
    assert.equal((await exportWithFile.text()).includes(localFile.storage_key), false);
    const fileDownload = await fetch(`${base}/api/field-files/${localUpload.data.file_id}`, {
      headers: { Authorization: `Bearer ${tokens['tech.sup']}` },
    });
    assert.equal(fileDownload.status, 200);
    assert.equal(fileDownload.headers.get('content-type'), 'image/png');
    assert.equal(fileDownload.headers.get('x-content-type-options'), 'nosniff');
    assert.match(fileDownload.headers.get('content-disposition'), /^inline;/);
    assert.equal((await api('GET', `/api/field-files/${localUpload.data.file_id}`, null, 'ssr.op1')).status, 403);
    assert.equal((await api('POST', '/api/field-files', {
      data_url: photoDataUrl, name: 'auditor.png', scope: 'record', department_id: tech.id,
      record_type_id: rtId, field_id: photoField.data.id,
    }, 'auditor')).status, 403);
    assert.equal(fileRecordEvent.id, savedFileRecord.data.id);
    assert.equal(JSON.stringify(recordEvents).includes(localFile.storage_key), false);

    const invalidSignature = await api('POST', '/api/field-files', {
      data_url: 'data:image/png;base64,SGVsbG8=', name: 'spoof.png', scope: 'record', department_id: tech.id,
      record_type_id: rtId, field_id: photoField.data.id,
    }, 'tech.sup');
    assert.equal(invalidSignature.status, 415);
    const pdfForPhoto = await api('POST', '/api/field-files', {
      data_url: 'data:application/pdf;base64,JVBERi0xLjQ=', name: 'not-photo.pdf', scope: 'record', department_id: tech.id,
      record_type_id: rtId, field_id: photoField.data.id,
    }, 'tech.sup');
    assert.equal(pdfForPhoto.status, 415);
    const pdfUpload = await api('POST', '/api/field-files', {
      data_url: 'data:application/pdf;base64,JVBERi0xLjQK', name: 'safety-note.pdf', scope: 'record',
      department_id: tech.id, record_type_id: rtId, field_id: fileField.data.id,
    }, 'tech.sup');
    assert.equal(pdfUpload.status, 201, pdfUpload.data.error);
    const pdfRecord = await api('POST', '/api/records', {
      record_type_id: rtId, data: { tradesman_name: 'PDF file', supporting_file: pdfUpload.data.file_id },
    }, 'tech.sup');
    assert.equal(pdfRecord.status, 201, pdfRecord.data.error);
    const pdfDownload = await fetch(`${base}/api/field-files/${pdfUpload.data.file_id}`, {
      headers: { Authorization: `Bearer ${tokens['tech.sup']}` },
    });
    assert.equal(pdfDownload.status, 200);
    assert.equal(pdfDownload.headers.get('content-type'), 'application/pdf');
    assert.match(pdfDownload.headers.get('content-disposition'), /^attachment;/);
    const tooLarge = Buffer.alloc(3 * 1024 * 1024);
    Buffer.from('%PDF-1.4').copy(tooLarge);
    const oversizedUpload = await api('POST', '/api/field-files', {
      data_url: `data:application/pdf;base64,${tooLarge.toString('base64')}`, name: 'large.pdf',
      scope: 'record', department_id: tech.id, record_type_id: rtId, field_id: fileField.data.id,
    }, 'tech.sup');
    assert.equal(oversizedUpload.status, 413);

    const vercelBefore = process.env.VERCEL;
    const testStorage = require('../server/private-field-file-storage');
    try {
      process.env.VERCEL = '1';
      delete process.env.ECMS_TEST_FIELD_FILE_STORAGE;
      testStorage.resetHealthCache();
      const noDurableStorage = await api('GET', '/api/field-files/capability', null, 'tech.sup');
      assert.deepEqual(noDurableStorage.data, { available: false, reason: 'storage_not_durable' });
      const unavailableUpload = await api('POST', '/api/field-files', {
        data_url: photoDataUrl, name: 'unavailable.png', scope: 'record', department_id: tech.id,
        record_type_id: rtId, field_id: photoField.data.id,
      }, 'tech.sup');
      assert.equal(unavailableUpload.status, 503);
      assert.equal(unavailableUpload.data.code, 'custom_field_files_unavailable');

      process.env.ECMS_TEST_FIELD_FILE_STORAGE = 'memory';
      const fakeObjects = new Map();
      const allowedTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
      testStorage.injectBackendForTests({
        async put(key, bytes, mime) {
          assert(allowedTypes.has(mime), 'Fake bucket accepts only exact normalized MIME values.');
          fakeObjects.set(key, Buffer.from(bytes));
        },
        async get(key) {
          const bytes = fakeObjects.get(key);
          if (!bytes) throw Object.assign(new Error('missing'), { status: 404 });
          return Buffer.from(bytes);
        },
        async delete(key) { fakeObjects.delete(key); },
        async health() { return { available: true, reason: null }; },
      });
      const fakeCapability = await api('GET', '/api/field-files/capability', null, 'tech.sup');
      assert.deepEqual(fakeCapability.data, { available: true, reason: null });
      const fakeUpload = await api('POST', '/api/field-files', {
        data_url: photoDataUrl, name: 'fake.png', scope: 'record', department_id: tech.id,
        record_type_id: rtId, field_id: photoField.data.id,
      }, 'tech.sup');
      assert.equal(fakeUpload.status, 201, fakeUpload.data.error);
      const fakeFile = await db.prepare('SELECT * FROM custom_field_files WHERE id=?').get(fakeUpload.data.file_id);
      assert(fakeFile.storage_key.startsWith('supabase/'));
      assert.equal(JSON.stringify(fakeUpload.data).includes(fakeFile.storage_key), false);
      const fakeRecord = await api('POST', '/api/records', {
        record_type_id: rtId, data: { tradesman_name: 'Fake storage', photo_attachment: fakeUpload.data.file_id },
      }, 'tech.sup');
      assert.equal(fakeRecord.status, 201, fakeRecord.data.error);
      const fakeDownload = await fetch(`${base}/api/field-files/${fakeUpload.data.file_id}`, {
        headers: { Authorization: `Bearer ${tokens['tech.sup']}` },
      });
      assert.equal(fakeDownload.status, 200);

      testStorage.injectBackendForTests({
        async put() { throw new Error('must not upload when health fails'); },
        async get() { throw new Error('must not read when health fails'); },
        async delete() {},
        async health() { return { available: false, reason: 'storage_unavailable' }; },
      });
      const failedHealth = await api('GET', '/api/field-files/capability', null, 'tech.sup');
      assert.deepEqual(failedHealth.data, { available: false, reason: 'storage_unavailable' });
      const failedHealthUpload = await api('POST', '/api/field-files', {
        data_url: photoDataUrl, name: 'unavailable.png', scope: 'record', department_id: tech.id,
        record_type_id: rtId, field_id: photoField.data.id,
      }, 'tech.sup');
      assert.equal(failedHealthUpload.status, 503);
      assert.equal(failedHealthUpload.data.code, 'custom_field_files_unavailable');
      testStorage.injectBackendForTests(null);
    } finally {
      if (vercelBefore === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = vercelBefore;
      delete process.env.ECMS_TEST_FIELD_FILE_STORAGE;
      testStorage.resetHealthCache();
    }

    const replacementUpload = await api('POST', '/api/field-files', {
      data_url: photoDataUrl, name: 'replacement.png', scope: 'record', department_id: tech.id,
      record_type_id: rtId, entity_id: savedFileRecord.data.id, field_id: photoField.data.id,
    }, 'tech.sup');
    assert.equal(replacementUpload.status, 201, replacementUpload.data.error);
    assert.equal((await api('PUT', `/api/records/${savedFileRecord.data.id}`, {
      data: { photo_attachment: replacementUpload.data.file_id },
    }, 'tech.sup')).status, 200);
    assert.equal((await api('GET', `/api/field-files/${localUpload.data.file_id}`, null, 'tech.sup')).status, 404);
    assert.equal(fs.existsSync(path.join(privateFieldFileDir, localFile.storage_key.slice('local/'.length))), true);
    assert.equal((await api('PUT', `/api/records/${savedFileRecord.data.id}`, {
      data: { photo_attachment: '' },
    }, 'tech.sup')).status, 200);
    assert.equal((await api('GET', `/api/field-files/${replacementUpload.data.file_id}`, null, 'tech.sup')).status, 404);
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM custom_field_files WHERE id IN (?,?)')
      .get(localUpload.data.file_id, replacementUpload.data.file_id)).count, 2);

    const taskPhotoUpload = await api('POST', '/api/field-files', {
      data_url: photoDataUrl, name: 'task.png', scope: 'task', department_id: tech.id,
      field_id: taskPhotoField.data.id,
    }, 'tech.sup');
    assert.equal(taskPhotoUpload.status, 201, taskPhotoUpload.data.error);
    const taskFileEventPromise = new Promise((resolve) => {
      const listener = (task) => {
        if (task.custom?.task_photo !== taskPhotoUpload.data.file_id) return;
        sock.off('task:update', listener);
        resolve(task);
      };
      sock.on('task:update', listener);
    });
    const taskWithFile = await api('POST', '/api/tasks', {
      department_id: tech.id, title: 'Private task file', assignee_id: elec.id,
      custom: { job_card_no: 'FILE-1', location: 'Block A', task_photo: taskPhotoUpload.data.file_id },
    }, 'tech.sup');
    const taskFileEvent = await taskFileEventPromise;
    assert.equal(taskWithFile.status, 201, taskWithFile.data.error);
    assert.equal(taskFileEvent.id, taskWithFile.data.id);
    assert.equal(JSON.stringify(taskWithFile.data).includes('storage_key'), false);
    assert.equal((await api('GET', `/api/field-files/${taskPhotoUpload.data.file_id}`, null, 'tech.elec')).status, 200);
    assert.equal((await api('GET', `/api/field-files/${taskPhotoUpload.data.file_id}`, null, 'tech.plumb')).status, 404);

    const employeeFileUpload = await api('POST', '/api/field-files', {
      data_url: photoDataUrl, name: 'employee.pdf', scope: 'employee', department_id: tech.id,
      field_id: employeeFileField.data.id, entity_id: elec.id,
    }, 'tech.head');
    assert.equal(employeeFileUpload.status, 201, employeeFileUpload.data.error);
    const employeeFieldsSaved = await api('PUT', `/api/users/${elec.id}/custom`, {
      data: { employee_document: employeeFileUpload.data.file_id },
    }, 'tech.head');
    assert.equal(employeeFieldsSaved.status, 200, employeeFieldsSaved.data.error);
    assert.equal(JSON.stringify(employeeFieldsSaved.data).includes('storage_key'), false);
    assert.equal((await api('GET', `/api/field-files/${employeeFileUpload.data.file_id}`, null, 'tech.elec')).status, 200);
    assert.equal((await api('GET', `/api/field-files/${employeeFileUpload.data.file_id}`, null, 'ssr.op1')).status, 403);
    const orphanFileId = '00000000-0000-4000-8000-000000000001';
    const orphanField = await db.prepare(`SELECT f.id,f.department_id FROM field_defs f
      WHERE f.scope='task' AND f.type IN ('file','photo') LIMIT 1`).get();
    if (orphanField) {
      await db.prepare(`INSERT INTO custom_field_files
        (id,department_id,field_id,scope,entity_id,storage_key,original_name,mime_type,byte_size,sha256,created_by,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        orphanFileId, orphanField.department_id, orphanField.id, 'task', null,
        'orphan-report-fixture-key', 'orphan.png', 'image/png', 12, '0'.repeat(64),
        1, new Date().toISOString(),
      );
    }
    const orphanOwnerReport = await api('GET', '/api/field-files/orphans', null, 'owner');
    assert.equal(orphanOwnerReport.status, 200);
    assert.equal(orphanOwnerReport.data.dry_run, true);
    assert.equal(Object.hasOwn(orphanOwnerReport.data, 'storage_key'), false);
    assert.equal(orphanOwnerReport.data.rows.some((row) => row.id === orphanFileId), Boolean(orphanField));
    assert.equal((await api('GET', '/api/field-files/orphans', null, 'tech.head')).status, 403);
    assert.equal((await api('GET', '/api/field-files/orphans', null, 'auditor')).status, 200);
    const orphanAuditorReport = await api('GET', '/api/field-files/orphans', null, 'auditor');
    for (const row of orphanAuditorReport.data.rows) {
      assert.equal(Object.hasOwn(row, 'id'), false);
      assert.equal(Object.hasOwn(row, 'uploader'), false);
      assert.equal(Object.hasOwn(row, 'storage_key'), false);
    }
    if (orphanField) await db.prepare('DELETE FROM custom_field_files WHERE id=?').run(orphanFileId);
    ok('private field-file uploads enforce signatures, size, permissions, storage capability, replace/remove retention, and key privacy');
    r = await api('POST', '/api/trades', { department_id: tech.id, name: 'Welder' }, 'tech.head'); assert.equal(r.status, 201); ok('department adds its own trade');

    // end of day
    r = await api('GET', `/api/eod?dept=${tech.id}`, null, 'tech.head'); assert(r.data.totals.planned >= 4); assert(r.data.tomorrow.plan.length >= 1); assert(Array.isArray(r.data.per_trade));
    ok(`EOD report: planned ${r.data.totals.planned}, done ${r.data.totals.done}, worked ${r.data.totals.worked_seconds}s, plan ${r.data.tomorrow.plan.length}`);
    r = await api('POST', '/api/eod/close', { dept: tech.id }, 'tech.head'); assert.equal(r.status, 200); assert(r.data.carried >= 1); ok('day closed, carried ' + r.data.carried);
    assert.equal((await api('POST', '/api/eod/close', { dept: tech.id }, 'tech.head')).status, 400); ok('cannot close twice');
    r = await api('GET', '/api/eod/summary', null, 'owner'); assert.equal(r.data.length, 9); ok('owner org summary includes the custom module-test department');
    const adminDept = await db.prepare("SELECT id FROM departments WHERE code='ADM'").get();
    await db.prepare("UPDATE departments SET code='LEGACY_ADMIN',name='Admin' WHERE id=?").run(adminDept.id);
    await db.prepare("INSERT INTO departments (code,name,active) VALUES ('OLDTM','Historic Team',0)").run();
    r = await api('POST', '/api/departments', { code: 'OPS', name: 'Operations', name_ur: 'آپریشنز' }, 'owner');
    assert.equal(r.status, 201); assert.equal(r.data.code, 'OPS');
    assert.equal((await api('GET', '/api/channels', null, 'owner')).data.some((channel) => channel.department_id === r.data.id), true);
    assert.equal((await api('POST', '/api/departments', { code: 'OPS', name: 'Duplicate' }, 'owner')).status, 409);
    assert.equal((await api('POST', '/api/departments', { code: 'ADM', name: 'Administration & Support Workforce' }, 'owner')).status, 409);
    assert.equal((await api('POST', '/api/departments', { code: 'OTHER', name: 'Admin' }, 'owner')).status, 409);
    assert.equal((await api('POST', '/api/departments', { code: 'NEWTM', name: 'Historic Team' }, 'owner')).status, 409);
    assert.equal((await api('POST', '/api/departments', { code: 'OLDTM', name: 'Different name' }, 'owner')).status, 409);
    assert.equal((await api('POST', '/api/departments', { code: 'OTHER', name: 'Other' }, 'tech.head')).status, 403);
    assert.equal((await api('POST', '/api/departments', { code: 'X', name: 'Too Short Code' }, 'owner')).status, 400);
    assert.equal((await api('POST', '/api/departments', { code: 'TOOLONG11', name: 'Long Code' }, 'owner')).status, 400);
    assert.equal((await api('POST', '/api/departments', { code: 'QC', name: 'Q' }, 'owner')).status, 400);
    ok('owner department creation rejects duplicate code/name and Admin aliases, including inactive rows; non-owner is forbidden');
    const inactiveDepartments = await api('GET', '/api/departments/inactive', null, 'owner');
    assert.equal(inactiveDepartments.status, 200);
    assert(inactiveDepartments.data.some((department) => department.code === 'OLDTM'));
    assert.equal((await api('GET', '/api/departments/inactive', null, 'tech.head')).status, 403);
    assert.equal((await api('PUT', `/api/departments/${r.data.id}/active`, {
      active: false, confirmation: 'OPS',
    }, 'tech.head')).status, 403);
    const protectedAdmin = await api('PUT', `/api/departments/${adminDept.id}/active`, {
      active: false, confirmation: 'Admin',
    }, 'owner');
    assert.equal(protectedAdmin.status, 409);
    assert.equal(protectedAdmin.data.code, 'admin_department_protected');

    const lifecycleDepartment = await api('POST', '/api/departments', {
      code: 'LIFE', name: 'Lifecycle Fixture',
    }, 'owner');
    assert.equal(lifecycleDepartment.status, 201);
    const lifecycleId = Number(lifecycleDepartment.data.id);
    const lifecycleChannelCount = Number((await db.prepare('SELECT COUNT(*) AS count FROM channels WHERE department_id=?').get(lifecycleId)).count);
    const lifecycleModules = await api('PUT', `/api/departments/${lifecycleId}/modules`, {
      modules: { camera_wall: true },
    }, 'owner');
    assert.equal(lifecycleModules.status, 200);
    const lifecycleUser = await api('POST', '/api/users', {
      department_id: lifecycleId, username: 'lifecycle.blocker',
      full_name: 'Lifecycle Blocker', password: 'a-secure-test-password', role: 'staff',
    }, 'owner');
    assert.equal(lifecycleUser.status, 201);
    const employeeBlock = await api('PUT', `/api/departments/${lifecycleId}/active`, {
      active: false, confirmation: 'LIFE',
    }, 'owner');
    assert.equal(employeeBlock.status, 409);
    assert.deepEqual(employeeBlock.data.blockers, {
      open_tasks: 0, open_fault_tickets: 0, active_employees: 1,
    });
    const lifecycleUserId = Number(lifecycleUser.data.id);
    await db.prepare('UPDATE users SET active=0 WHERE id=?').run(lifecycleUserId);
    const lifecycleStamp = new Date().toISOString();
    const lifecycleTask = await db.prepare(`INSERT INTO tasks
      (title,department_id,status,custom,created_at,updated_at)
      VALUES (?,?,'not_started','{}',?,?)`).run('Open lifecycle blocker', lifecycleId, lifecycleStamp, lifecycleStamp);
    const taskBlock = await api('PUT', `/api/departments/${lifecycleId}/active`, {
      active: false, confirmation: 'Lifecycle Fixture',
    }, 'owner');
    assert.equal(taskBlock.status, 409);
    assert.deepEqual(taskBlock.data.blockers, {
      open_tasks: 1, open_fault_tickets: 0, active_employees: 0,
    });
    await db.prepare("UPDATE tasks SET status='done',completed_at=? WHERE id=?").run(lifecycleStamp, lifecycleTask.lastInsertRowid);
    const lifecycleOwnerId = Number((await db.prepare("SELECT id FROM users WHERE username='owner'").get()).id);
    const lifecycleTicket = await db.prepare(`INSERT INTO tech_tickets
      (department_id,requester_id,location,title,sla_due_at,created_at,updated_at)
      VALUES (?,?, 'Lifecycle area','Lifecycle fault',?,?,?)`).run(
      lifecycleId, lifecycleUserId, lifecycleStamp, lifecycleStamp, lifecycleStamp,
    );
    const ticketBlock = await api('PUT', `/api/departments/${lifecycleId}/active`, {
      active: false, confirmation: 'LIFE',
    }, 'owner');
    assert.equal(ticketBlock.status, 409);
    assert.deepEqual(ticketBlock.data.blockers, {
      open_tasks: 0, open_fault_tickets: 1, active_employees: 0,
    });
    await db.prepare("UPDATE tech_tickets SET status='closed' WHERE id=?").run(lifecycleTicket.lastInsertRowid);
    const lifecycleRegister = await db.prepare('INSERT INTO record_types (department_id,code,name) VALUES (?,?,?)')
      .run(lifecycleId, 'history', 'Lifecycle history');
    const lifecycleRecord = await db.prepare(`INSERT INTO records
      (record_type_id,department_id,data,created_by,created_at,updated_at)
      VALUES (?,?,?, ?,?,?)`).run(
      lifecycleRegister.lastInsertRowid, lifecycleId, JSON.stringify({ label: 'retained' }),
      lifecycleOwnerId, lifecycleStamp, lifecycleStamp,
    );
    const badConfirmation = await api('PUT', `/api/departments/${lifecycleId}/active`, {
      active: false, confirmation: 'wrong',
    }, 'owner');
    assert.equal(badConfirmation.status, 400);
    assert.equal(badConfirmation.data.code, 'department_confirmation_mismatch');
    const deactivated = await api('PUT', `/api/departments/${lifecycleId}/active`, {
      active: false, confirmation: 'Lifecycle Fixture',
    }, 'owner');
    assert.equal(deactivated.status, 200);
    assert.equal(Number(deactivated.data.active), 0);
    assert.equal((await api('GET', '/api/departments', null, 'owner')).data.some((department) => Number(department.id) === lifecycleId), false);
    const inactiveLifecycle = (await api('GET', '/api/departments/inactive', null, 'owner')).data
      .find((department) => Number(department.id) === lifecycleId);
    assert(inactiveLifecycle);
    assert.equal(inactiveLifecycle.modules.camera_wall, true);
    const inactiveCodeConflict = await api('POST', '/api/departments', {
      code: 'LIFE', name: 'Different name',
    }, 'owner');
    assert.equal(inactiveCodeConflict.status, 409);
    assert.equal(inactiveCodeConflict.data.code, 'inactive_department_conflict');
    assert.equal(Number(inactiveCodeConflict.data.department.id), lifecycleId);
    const inactiveNameConflict = await api('POST', '/api/departments', {
      code: 'DIFF', name: 'Lifecycle Fixture',
    }, 'owner');
    assert.equal(inactiveNameConflict.status, 409);
    assert.equal(inactiveNameConflict.data.code, 'inactive_department_conflict');
    assert.equal((await api('POST', '/api/users', {
      department_id: lifecycleId, username: 'lifecycle.after-deactivate',
      full_name: 'Blocked Lifecycle Employee', password: 'a-secure-test-password', role: 'staff',
    }, 'owner')).status, 400);
    const reactivated = await api('PUT', `/api/departments/${lifecycleId}/active`, { active: true }, 'owner');
    assert.equal(reactivated.status, 200);
    assert.equal(Number(reactivated.data.active), 1);
    assert.equal(reactivated.data.modules.camera_wall, true);
    assert.deepEqual((await db.prepare(`SELECT action FROM audit_log
      WHERE entity='department' AND entity_id=? AND action IN ('deactivate','reactivate') ORDER BY id`).all(lifecycleId))
      .map((entry) => entry.action), ['deactivate', 'reactivate']);
    assert.equal(Number((await db.prepare('SELECT COUNT(*) AS count FROM channels WHERE department_id=?').get(lifecycleId)).count), lifecycleChannelCount);
    assert.equal(Number((await db.prepare('SELECT COUNT(*) AS count FROM record_types WHERE id=? AND department_id=?').get(lifecycleRegister.lastInsertRowid, lifecycleId)).count), 1);
    assert.equal(Number((await db.prepare('SELECT COUNT(*) AS count FROM records WHERE id=? AND department_id=?').get(lifecycleRecord.lastInsertRowid, lifecycleId)).count), 1);
    assert.equal((await api('GET', '/api/departments/inactive', null, 'owner')).data.some((department) => Number(department.id) === lifecycleId), false);
    ok('owner-only department deactivate/revive, all blockers, typed confirmation, inactive duplicate offer, audit-safe data and module retention');
    const security = depts.find((d) => d.code === 'SEC');
    const guards = (await api('GET', `/api/users?dept=${security.id}`, null, 'sec.head')).data;
    const host = guards.find((u) => u.username === 'sec.guard1');
    r = await api('POST', '/api/visitors', { department_id: security.id, visitor_name: 'Ahmed Khan', id_number: 'ID-7788', purpose: 'Maintenance meeting', host_user_id: host.id }, 'sec.head');
    assert.equal(r.status, 201); const visitorId = r.data.id; assert.equal(r.data.status, 'pending');
    assert((await api('GET', '/api/visitor-approvals', null, 'sec.guard1')).data.some((visitor) => visitor.id === visitorId));
    assert.equal((await api('GET', `/api/visitors?dept=${security.id}`, null, 'tech.elec')).status, 403);
    assert.equal((await api('POST', `/api/visitors/${visitorId}/check-in`, null, 'sec.head')).status, 409);
    assert.equal((await api('POST', `/api/visitors/${visitorId}/decision`, { decision: 'approved' }, 'tech.elec')).status, 403);
    const auditorHost = await db.prepare("SELECT id FROM users WHERE username='auditor'").get();
    await db.prepare('UPDATE visitors SET host_user_id=? WHERE id=?').run(auditorHost.id, visitorId);
    r = await api('POST', `/api/visitors/${visitorId}/decision`, { decision: 'approved' }, 'auditor');
    assert.equal(r.status, 403);
    assert.equal(r.data.error, 'Auditors have read-only access');
    const visitorAfterAuditorAttempt = await db.prepare('SELECT status,decision_by FROM visitors WHERE id=?').get(visitorId);
    assert.equal(visitorAfterAuditorAttempt.status, 'pending');
    assert.equal(visitorAfterAuditorAttempt.decision_by, null);
    await db.prepare('UPDATE visitors SET host_user_id=? WHERE id=?').run(host.id, visitorId);
    r = await api('POST', `/api/visitors/${visitorId}/decision`, { decision: 'approved' }, 'sec.guard1');
    assert.equal(r.status, 200); assert.equal(r.data.status, 'approved'); assert.match(r.data.gate_pass, /^[A-F0-9]{8}$/);
    r = await api('POST', `/api/visitors/${visitorId}/check-in`, null, 'sec.head'); assert.equal(r.status, 200); assert.equal(r.data.status, 'checked_in');
    assert.equal((await api('POST', `/api/visitors/${visitorId}/check-in`, null, 'sec.head')).status, 409);
    r = await api('POST', `/api/visitors/${visitorId}/check-out`, null, 'sec.head'); assert.equal(r.status, 200); assert.equal(r.data.status, 'checked_out');
    r = await api('POST', '/api/visitors', { department_id: security.id, visitor_name: 'Rehan Malik', purpose: 'Document delivery', host_user_id: host.id }, 'sec.head'); assert.equal(r.status, 201);
    assert.equal((await api('POST', `/api/visitors/${r.data.id}/decision`, { decision: 'rejected' }, 'sec.guard1')).status, 400);
    r = await api('POST', `/api/visitors/${r.data.id}/decision`, { decision: 'rejected', note: 'Host unavailable' }, 'sec.guard1'); assert.equal(r.status, 200); assert.equal(r.data.status, 'rejected');
    ok('Security visitor request, host approval, gate pass, checked-in/out status, rejection and department isolation');
    assert.equal((await api('PUT', `/api/departments/${security.id}/modules`, {
      modules: { security: false },
    }, 'owner')).status, 200);
    assert.equal((await api('GET', `/api/visitors?dept=${security.id}`, null, 'owner')).status, 404);
    assert.deepEqual((await api('GET', '/api/visitor-approvals', null, 'sec.guard1')).data, []);
    assert.equal((await api('POST', `/api/visitors/${visitorId}/check-out`, null, 'sec.head')).status, 404);
    assert.equal((await api('PUT', `/api/departments/${security.id}/modules`, {
      modules: { security: true },
    }, 'owner')).status, 200);
    ok('Security module disabled state gates visitor read, approval, and check-in/out routes');

    const checkpoints = [];
    for (const [sequence, name] of [[1, 'Main gate'], [2, 'Control room'], [3, 'North wing']]) {
      r = await api('POST', '/api/patrol/checkpoints', { department_id: security.id, name, sequence }, 'sec.head');
      assert.equal(r.status, 201); assert.match(r.data.code, /^[A-F0-9]{12}$/); checkpoints.push(r.data);
    }
    assert.equal((await api('POST', '/api/patrol/checkpoints', { department_id: security.id, name: 'Duplicate', sequence: 1 }, 'sec.head')).status, 409);
    assert.equal((await api('POST', '/api/patrol/checkpoints', { department_id: security.id, name: 'Forbidden', sequence: 4 }, 'sec.guard1')).status, 403);
    assert.equal((await api('GET', `/api/patrol?dept=${security.id}`, null, 'tech.elec')).status, 403);
    r = await api('POST', '/api/patrol/rounds', { department_id: security.id }, 'sec.guard1'); assert.equal(r.status, 201); const roundId = r.data.id;
    assert.equal((await api('POST', '/api/patrol/rounds', { department_id: security.id }, 'sec.guard1')).status, 409);
    assert.equal((await api('POST', `/api/patrol/rounds/${roundId}/scan`, { code: 'invalid' }, 'sec.guard1')).status, 400);
    r = await api('POST', `/api/patrol/rounds/${roundId}/scan`, { code: `EMS-PATROL:${checkpoints[2].code}` }, 'sec.guard1');
    assert.equal(r.status, 409); assert.equal(r.data.alert.missed_checkpoint, 'Main gate');
    r = await api('GET', `/api/patrol?dept=${security.id}`, null, 'sec.guard1'); assert.equal(r.data.alerts.length, 1); assert.equal(r.data.rounds[0].next_checkpoint.name, 'Main gate');
    assert.equal((await api('GET', `/api/patrol?dept=${security.id}`, null, 'sec.head')).data.alerts[0].status, 'open');
    for (const checkpoint of checkpoints) {
      r = await api('POST', `/api/patrol/rounds/${roundId}/scan`, { code: `EMS-PATROL:${checkpoint.code}` }, 'sec.guard1');
      assert.equal(r.status, 201); assert.equal(r.data.completed, checkpoint.sequence === 3);
    }
    assert.equal((await api('POST', `/api/patrol/rounds/${roundId}/scan`, { code: `EMS-PATROL:${checkpoints[2].code}` }, 'sec.guard1')).status, 409);
    const patrolAlert = (await api('GET', `/api/patrol?dept=${security.id}`, null, 'sec.head')).data.alerts[0];
    assert.equal((await api('POST', `/api/patrol/alerts/${patrolAlert.id}/resolve`, { note: 'Reviewed with the patrol officer' }, 'sec.guard1')).status, 403);
    assert.equal((await api('POST', `/api/patrol/alerts/${patrolAlert.id}/resolve`, { note: 'Reviewed with the patrol officer' }, 'sec.head')).status, 200);
    assert.equal((await api('GET', `/api/patrol?dept=${security.id}`, null, 'sec.head')).data.alerts[0].status, 'resolved');
    const patrolAuditor = await db.prepare("SELECT id,department_id FROM users WHERE username='auditor' AND role='auditor'").get();
    await db.prepare('UPDATE users SET department_id=? WHERE id=?').run(security.id, patrolAuditor.id);
    const auditorRound = await db.prepare(`INSERT INTO patrol_rounds
      (department_id,user_id,status,started_at,created_at)
      VALUES (?,?,'in_progress',?,?)`).run(security.id, patrolAuditor.id, new Date().toISOString(), new Date().toISOString());
    for (let attempt = 0; attempt < 2; attempt++) {
      r = await api('POST', `/api/patrol/rounds/${auditorRound.lastInsertRowid}/cancel`, { reason: 'Read-only permission check' }, 'auditor');
      assert.equal(r.status, 403);
      assert.equal(r.data.error, 'Auditors have read-only access');
    }
    assert.equal((await db.prepare('SELECT status FROM patrol_rounds WHERE id=?').get(auditorRound.lastInsertRowid)).status, 'in_progress');
    await db.prepare('UPDATE users SET department_id=? WHERE id=?').run(patrolAuditor.department_id, patrolAuditor.id);
    r = await api('POST', '/api/patrol/rounds', { department_id: security.id }, 'sec.guard1');
    assert.equal(r.status, 201);
    assert.equal((await api('POST', `/api/patrol/rounds/${r.data.id}/cancel`, { reason: 'Officer ending own test round' }, 'sec.guard1')).status, 200);
    r = await api('POST', '/api/patrol/rounds', { department_id: security.id }, 'sec.guard1');
    assert.equal(r.status, 201);
    assert.equal((await api('POST', `/api/patrol/rounds/${r.data.id}/cancel`, { reason: 'Supervisor ending test round' }, 'sec.head')).status, 200);
    ok('Security patrol setup, auditor read-only cancellation, owner/supervisor cancellation, and round lifecycle');

    // Shift handover, Incident -> Auto-task, Panic broadcast, Gate log, Equipment register
    r = await api('POST', '/api/security/handovers', { department_id: security.id, summary: 'All gates locked, 1 contractor inside', keys_equipment: 'Gate 1 keys, Radio #3', incoming_user_id: guards.find((u) => u.username === 'sec.head').id }, 'sec.guard1');
    assert.equal(r.status, 201); const handoverId = r.data.id;
    assert.equal((await api('POST', `/api/security/handovers/${handoverId}/ack`, {}, 'sec.guard1')).status, 403);
    assert.equal((await api('GET', `/api/security/handovers?dept=${security.id}`, null, 'tech.elec')).status, 403);
    r = await api('POST', `/api/security/handovers/${handoverId}/ack`, { ack_note: 'Keys and log verified' }, 'sec.head');
    assert.equal(r.status, 200); assert.equal(r.data.status, 'acknowledged');

    r = await api('POST', '/api/security/incidents', { department_id: security.id, incident_type: 'trespass', severity: 'high', location: 'North Fence', description: 'Unidentified person near perimeter' }, 'sec.guard1');
    assert.equal(r.status, 201); const incidentId = r.data.id; assert(r.data.task_id);
    const secTasks = (await api('GET', `/api/tasks?dept=${security.id}`, null, 'sec.head')).data;
    const autoTask = secTasks.find((t) => t.id === r.data.task_id);
    assert(autoTask && autoTask.priority === 'high' && /trespass/i.test(autoTask.title));
    assert.equal((await api('POST', `/api/security/incidents/${incidentId}/resolve`, { resolution_note: 'Done' }, 'sec.guard1')).status, 403);
    assert.equal((await api('POST', `/api/security/incidents/${incidentId}/resolve`, {}, 'sec.head')).status, 400);
    r = await api('POST', `/api/security/incidents/${incidentId}/resolve`, { resolution_note: 'Area cleared and patrol increased' }, 'sec.head');
    assert.equal(r.status, 200); assert.equal(r.data.status, 'resolved');

    r = await api('POST', '/api/security/panic', { department_id: security.id, location: 'Main Gate', message: 'Backup needed immediately' }, 'sec.guard1');
    assert.equal(r.status, 201); const panicId = r.data.id;
    assert.equal((await api('GET', '/api/panic/active', null, 'owner')).data.length, 1);
    assert.equal((await api('GET', '/api/panic/active', null, 'tech.elec')).data.length, 0);
    assert.equal((await api('POST', '/api/security/panic', { department_id: security.id }, 'auditor')).status, 403);
    r = await api('POST', `/api/security/panic/${panicId}/ack`, null, 'sec.head'); assert.equal(r.status, 200); assert.equal(r.data.status, 'acknowledged');
    assert.equal((await api('POST', `/api/security/panic/${panicId}/resolve`, { resolution_note: 'False alarm' }, 'sec.guard1')).status, 403);
    r = await api('POST', `/api/security/panic/${panicId}/resolve`, { resolution_note: 'Backup arrived, situation normal' }, 'sec.head');
    assert.equal(r.status, 200); assert.equal(r.data.status, 'resolved');
    assert.equal((await api('GET', '/api/panic/active', null, 'owner')).data.length, 0);

    r = await api('POST', '/api/security/gate-logs', { department_id: security.id, entry_kind: 'vehicle', direction: 'in', vehicle_no: 'LEA-9988', driver_name: 'Tariq', purpose: 'Equipment delivery' }, 'sec.guard1');
    assert.equal(r.status, 201); const gateId = r.data.id;
    assert.equal((await api('POST', `/api/security/gate-logs/${gateId}/exit`, null, 'sec.guard1')).status, 200);
    assert.equal((await api('POST', `/api/security/gate-logs/${gateId}/exit`, null, 'sec.guard1')).status, 409);

    r = await api('POST', '/api/security/equipment', { department_id: security.id, item_name: 'Main Gate Keys', item_code: 'KEY-01', issued_to: host.id, issue_note: 'Night shift' }, 'sec.head');
    assert.equal(r.status, 201); const equipId = r.data.id;
    assert.equal((await api('POST', `/api/security/equipment/${equipId}/return`, { return_note: 'All intact' }, 'sec.guard1')).status, 200);
    assert.equal((await api('POST', `/api/security/equipment/${equipId}/return`, {}, 'sec.guard1')).status, 409);
    ok('Security shift handover, incident auto-task, panic broadcast, vehicle/material gate log and key/equipment register');

    // Phase D: Technical fault tickets, SLA, rating auto-reopen, Preventive Maintenance
    assert.equal((await api('POST', '/api/tech/tickets', { title: 'x', location: 'y' }, 'auditor')).status, 403);
    r = await api('POST', '/api/tech/tickets', { title: 'UPS beeping continuously', location: 'Accounts Hall', asset_code: 'UPS-02', priority: 'urgent', description: 'Battery fault light on' }, 'acc.head');
    assert.equal(r.status, 201); const ticketId = r.data.id; assert(r.data.task_id && r.data.sla_due_at);
    assert((await api('GET', '/api/tech/tickets', null, 'ssr.op1')).data.rows.every((x) => x.id !== ticketId));
    assert((await api('GET', '/api/tech/tickets', null, 'acc.head')).data.rows.some((x) => x.id === ticketId));
    assert.equal((await api('POST', `/api/tech/tickets/${ticketId}/status`, { status: 'fixed' }, 'acc.head')).status, 403);
    r = await api('POST', `/api/tech/tickets/${ticketId}/status`, { status: 'working' }, 'tech.sup'); assert.equal(r.status, 200); assert.equal(r.data.status, 'working');
    r = await api('POST', `/api/tech/tickets/${ticketId}/status`, { status: 'fixed' }, 'tech.sup'); assert.equal(r.status, 200); assert.equal(r.data.status, 'fixed');
    r = await api('POST', `/api/tech/tickets/${ticketId}/feedback`, { rating: 2, comment: 'Still beeping' }, 'acc.head');
    assert.equal(r.status, 200); assert.equal(r.data.status, 'reopened');
    await api('POST', `/api/tech/tickets/${ticketId}/status`, { status: 'fixed' }, 'tech.sup');
    r = await api('POST', `/api/tech/tickets/${ticketId}/feedback`, { rating: 5, comment: 'Fixed properly' }, 'acc.head');
    assert.equal(r.status, 200); assert.equal(r.data.status, 'closed');
    assert.equal((await api('POST', '/api/tech/tickets/check-sla', {}, 'acc.head')).status, 403);
    assert.equal((await api('POST', '/api/tech/tickets/check-sla', {}, 'tech.sup')).status, 200);

    assert.equal((await api('POST', '/api/tech/pm', { asset_name: 'Gen 1', frequency: 'weekly' }, 'tech.elec')).status, 403);
    r = await api('POST', '/api/tech/pm', { asset_name: 'Main Generator', asset_code: 'GEN-01', location: 'Power Room', frequency: 'weekly', assignee_id: elec.id, checklist: 'Check oil & coolant' }, 'tech.head');
    assert.equal(r.status, 201);
    r = await api('POST', '/api/tech/pm/run', {}, 'tech.sup');
    assert.equal(r.status, 200); assert(r.data.created_count >= 1);
    ok('Technical fault tickets, live status, rating auto-reopen, SLA check and PM schedules');

    // Phase D: SSR camera health check + PBX extension search & CDR import
    const mockCamServer = http.createServer((req, res) => {
      res.writeHead(req.url === '/ok' ? 200 : 500);
      res.end(req.url === '/ok' ? 'ok' : 'fail');
    });
    await new Promise((resolve) => mockCamServer.listen(0, '127.0.0.1', resolve));
    const camPort = mockCamServer.address().port;
    try {
      await api('POST', '/api/records', { record_type_id: cam.id, data: { camera_name: 'Probe OK Cam', stream_type: 'snapshot', stream_url: `http://127.0.0.1:${camPort}/ok`, status: 'Offline' } }, 'ssr.op1');
      await api('POST', '/api/records', { record_type_id: cam.id, data: { camera_name: 'Probe Fail Cam', stream_type: 'snapshot', stream_url: `http://127.0.0.1:${camPort}/fail`, status: 'Online' } }, 'ssr.op1');
      r = await api('POST', '/api/ssr/cameras/health-check', {}, 'ssr.op1');
      assert.equal(r.status, 200);
      assert(r.data.online >= 1 && r.data.offline >= 1);
      const failResult = r.data.results.find((x) => x.camera_name === 'Probe Fail Cam');
      assert(failResult && failResult.status === 'offline' && failResult.fault_task_id);
      assert((await api('GET', '/api/ssr/cameras/health', null, 'ssr.head')).data.rows.length >= 2);
      const { intervalFromEnv, tickOnce, isWorkerEnabled, startWorker } = require('../server/ssr-camera-health-worker');
      assert.equal(isWorkerEnabled({}), false);
      assert.equal(isWorkerEnabled({ SSR_CAMERA_HEALTH_WORKER_ENABLED: '1' }), true);
      assert.equal(startWorker({ env: {}, tick: () => { throw new Error('disabled worker must not tick'); } }), null);
      assert.equal(intervalFromEnv({}), 300000);
      assert.throws(() => intervalFromEnv({ SSR_CAMERA_HEALTH_WORKER_INTERVAL_MS: 'not-a-number' }), /must be between/);
      let workerTicks = 0;
      let workerClosed = false;
      const runningWorker = startWorker({
        env: { SSR_CAMERA_HEALTH_WORKER_ENABLED: '1', SSR_CAMERA_HEALTH_WORKER_INTERVAL_MS: '1000' },
        tick: async () => { workerTicks++; return { checked: 1, online: 1, offline: 0 }; },
        logger: { log() {}, error() {} },
        closeDb: () => { workerClosed = true; },
      });
      assert.equal(workerTicks, 1);
      await runningWorker.stop();
      assert.equal(workerTicks, 1);
      assert.equal(workerClosed, true);
      const tickResult = await tickOnce();
      assert(tickResult.checked >= 2 && tickResult.online >= 1 && tickResult.offline >= 1);
      const systemCheck = await db.prepare('SELECT checked_by FROM ssr_camera_checks ORDER BY id DESC LIMIT 1').get();
      assert.equal(systemCheck.checked_by, null);
    } finally { mockCamServer.close(); }
    ok('one-shot SSR camera worker tick persists health without an interactive actor and is disabled by default');

    delete process.env.ASTERISK_AMI_HOST;
    delete process.env.ASTERISK_AMI_PORT;
    delete process.env.ASTERISK_AMI_USERNAME;
    delete process.env.ASTERISK_AMI_SECRET;
    delete process.env.ASTERISK_AMI_TIMEOUT_MS;
    r = await api('GET', '/api/ssr/exchange/live-status', null, 'ssr.op1');
    assert.equal(r.status, 503);
    assert.equal(r.data.status, 'not_configured');
    assert.equal((await api('GET', '/api/ssr/exchange/live-status', null, 'tech.head')).status, 403);
    process.env.ASTERISK_AMI_HOST = '127.0.0.1';
    process.env.ASTERISK_AMI_SECRET = `invalid-secret-${process.pid}`;
    r = await api('GET', '/api/ssr/exchange/live-status', null, 'ssr.op1');
    assert.equal(r.status, 503);
    assert.equal(r.data.status, 'unavailable');
    assert.equal(JSON.stringify(r.data).includes(process.env.ASTERISK_AMI_SECRET), false);
    delete process.env.ASTERISK_AMI_HOST;
    delete process.env.ASTERISK_AMI_SECRET;
    process.env.ASTERISK_AMI_HOST = 'invalid host';
    process.env.ASTERISK_AMI_PORT = '5038';
    process.env.ASTERISK_AMI_USERNAME = 'smoke-test';
    process.env.ASTERISK_AMI_SECRET = `invalid-host-secret-${process.pid}`;
    r = await api('GET', '/api/ssr/exchange/live-status', null, 'ssr.op1');
    assert.equal(r.status, 503);
    assert.equal(JSON.stringify(r.data).includes(process.env.ASTERISK_AMI_SECRET), false);
    for (const key of ['ASTERISK_AMI_HOST', 'ASTERISK_AMI_PORT', 'ASTERISK_AMI_USERNAME', 'ASTERISK_AMI_SECRET']) {
      delete process.env[key];
    }

    const amiSecret = `test-secret-${process.pid}`;
    const mockAmiServer = net.createServer((socket) => {
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let boundary = buffer.indexOf('\r\n\r\n');
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 4);
          boundary = buffer.indexOf('\r\n\r\n');
          const actionId = frame.match(/^ActionID:\s*(.+)$/im)?.[1];
          if (/^Action:\s*Login/im.test(frame)) {
            socket.write(`Response: Success\r\nActionID: ${actionId}\r\nMessage: Authentication accepted\r\n\r\n`);
          } else if (/^Action:\s*CoreShowChannels/im.test(frame)) {
            socket.write(`Event: CoreShowChannel\r\nActionID: ${actionId}\r\nChannel: PJSIP/101-0001\r\nCallerIDNum: 101\r\nConnectedLineNum: 200\r\nDuration: 00:01:02\r\nChannelStateDesc: Up\r\n\r\n`);
            socket.write(`Event: CoreShowChannelsComplete\r\nActionID: ${actionId}\r\n\r\n`);
          }
        }
      });
    });
    await new Promise((resolve) => mockAmiServer.listen(0, '127.0.0.1', resolve));
    const amiPort = mockAmiServer.address().port;
    process.env.ASTERISK_AMI_HOST = '127.0.0.1';
    process.env.ASTERISK_AMI_PORT = String(amiPort);
    process.env.ASTERISK_AMI_USERNAME = 'smoke-test';
    process.env.ASTERISK_AMI_SECRET = amiSecret;
    process.env.ASTERISK_AMI_TIMEOUT_MS = '2000';
    try {
      r = await api('GET', '/api/ssr/exchange/live-status', null, 'ssr.op1');
      assert.equal(r.status, 200);
      assert.equal(r.data.status, 'available');
      assert.equal(r.data.channels.length, 1);
      assert.equal(r.data.channels[0].caller, '101');
      assert.equal(JSON.stringify(r.data).includes(amiSecret), false);
    } finally {
      await new Promise((resolve) => mockAmiServer.close(resolve));
    }
    process.env.ASTERISK_AMI_PORT = String(amiPort);
    r = await api('GET', '/api/ssr/exchange/live-status', null, 'ssr.op1');
    assert.equal(r.status, 503);
    assert.equal(r.data.status, 'unavailable');
    assert.equal(JSON.stringify(r.data).includes(amiSecret), false);
    for (const key of ['ASTERISK_AMI_HOST', 'ASTERISK_AMI_PORT', 'ASTERISK_AMI_USERNAME', 'ASTERISK_AMI_SECRET', 'ASTERISK_AMI_TIMEOUT_MS']) {
      delete process.env[key];
    }
    ok('Asterisk AMI read-only status handles unconfigured, loopback success, access denial, and unreachable states');

    r = await api('GET', '/api/ssr/exchange/extensions?q=Gate', null, 'acc.head');
    assert.equal(r.status, 200); assert(r.data.rows.some((x) => /Gate/i.test(x.name_office || '')));
    const nowIso = new Date().toISOString();
    const cdrCsv = `call_at,from_ext,to_ext,direction,duration_seconds,note,external_ref\n${nowIso},101,110,internal,90,Morning check,cdr-smoke-1\n${nowIso},110,200,incoming,45,Visitor confirm,cdr-smoke-2`;
    r = await api('POST', '/api/ssr/exchange/cdr-import', { csv: cdrCsv }, 'ssr.op1');
    assert.equal(r.status, 201); assert.equal(r.data.imported, 2);
    r = await api('POST', '/api/ssr/exchange/cdr-import', { csv: cdrCsv }, 'ssr.op1');
    assert.equal(r.status, 201); assert.equal(r.data.imported, 0); assert.equal(r.data.skipped, 2);
    r = await api('GET', '/api/ssr/exchange/stats', null, 'ssr.op1');
    assert.equal(r.status, 200); assert(r.data.total_calls >= 2);
    ok('SSR camera health check, offline fault creation, extension directory search and PBX CDR import/stats');

    // Phase E: Supply (item master, GRN, indent -> approve -> issue, stock-take, reorder alerts)
    assert.equal((await api('POST', '/api/supply/items', { item_code: 'X', name: 'X' }, 'store1')).status, 403);
    r = await api('POST', '/api/supply/items', { item_code: 'CAB-10', name: 'Cat6 Cable Roll', unit: 'Box', min_qty: 3, opening_qty: 2, location: 'Rack C1' }, 'sup.head');
    assert.equal(r.status, 201); const itemId = r.data.id;
    assert((await api('GET', '/api/supply/alerts', null, 'store1')).data.rows.some((x) => x.id === itemId));
    r = await api('POST', '/api/supply/grn', { item_id: itemId, qty: 5, ref_no: 'GRN-100', vendor_name: 'ABC Cables' }, 'store1');
    assert.equal(r.status, 201); assert.equal(r.data.balance_after, 7);
    r = await api('POST', '/api/supply/indents', { item_id: itemId, qty_requested: 10, purpose: 'Campus network' }, 'tech.sup');
    assert.equal(r.status, 201); const bigIndent = r.data.id;
    await api('POST', `/api/supply/indents/${bigIndent}/decide`, { decision: 'approved' }, 'sup.head');
    assert.equal((await api('POST', `/api/supply/indents/${bigIndent}/issue`, {}, 'store1')).status, 409);
    r = await api('POST', '/api/supply/indents', { item_id: itemId, qty_requested: 4, purpose: 'Block A LAN' }, 'tech.sup');
    assert.equal(r.status, 201); const okIndent = r.data.id;
    assert.equal((await api('POST', `/api/supply/indents/${okIndent}/decide`, { decision: 'approved' }, 'store1')).status, 403);
    await api('POST', `/api/supply/indents/${okIndent}/decide`, { decision: 'approved' }, 'sup.head');
    r = await api('POST', `/api/supply/indents/${okIndent}/issue`, {}, 'store1');
    assert.equal(r.status, 200); assert.equal(r.data.status, 'issued');
    const st = await api('POST', '/api/supply/stock-take', { item_id: itemId, physical_qty: 2, note: 'Physical count' }, 'store1');
    assert.equal(st.status, 201); assert.equal(st.data.variance, -1);
    assert.equal((await api('POST', `/api/supply/stock-take/${st.data.id}/decide`, { decision: 'approved' }, 'sup.head')).status, 200);
    const ledger = (await api('GET', `/api/supply/ledger?item_id=${itemId}`, null, 'store1')).data.rows;
    assert.equal(ledger[0].balance_after, 2);
    ok('Supply item master, GRN, indent approval/issue, insufficient-stock protection, stock-take adjustment and reorder alerts');

    // Phase E: Vehicular (fleet registry, expiry/service alerts, GPS + geofence, trail, trip -> auto service task, maintenance)
    const expSoon = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
    r = await api('POST', '/api/vehicles', {
      reg_no: 'LEA-7700', vehicle_type: 'Bus', capacity: 45, current_km: 4800,
      service_interval_km: 5000, fitness_expiry: expSoon, traccar_device_id: 'phase-e-loopback-device',
    }, 'veh.head');
    assert.equal(r.status, 201); const vehId = r.data.id;
    assert.equal((await api('GET', '/api/vehicles/alerts', null, 'tech.elec')).status, 403);
    assert((await api('GET', '/api/vehicles/alerts', null, 'driver1')).data.alerts.some((a) => a.reg_no === 'LEA-7700' && a.kind === 'document'));
    assert.equal((await api('POST', '/api/vehicles/traccar-sync', {}, 'veh.head')).status, 400);
    assert.equal((await api('POST', '/api/vehicles/traccar-sync', {}, 'auditor')).status, 403);

    const traccarToken = `loopback-test-${process.pid}`;
    let traccarRequests = 0;
    const mockTraccarServer = http.createServer((req, res) => {
      traccarRequests++;
      if (req.headers.authorization !== `Bearer ${traccarToken}`) {
        res.writeHead(401).end();
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/devices') {
        res.end(JSON.stringify([{ id: 42, uniqueId: 'phase-e-loopback-device' }]));
      } else if (req.url === '/api/positions') {
        res.end(JSON.stringify([{ deviceId: 42, latitude: 31.52, longitude: 74.35, speed: 10 }]));
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise((resolve) => mockTraccarServer.listen(0, '127.0.0.1', resolve));
    const traccarPort = mockTraccarServer.address().port;
    process.env.TRACCAR_URL = `http://127.0.0.1:${traccarPort}`;
    process.env.TRACCAR_TOKEN = traccarToken;
    const traccarWorkerTest = require('../server/traccar-sync-worker');
    try {
      const vehicleList = await api('GET', '/api/vehicles', null, 'veh.head');
      assert.equal(vehicleList.status, 200);
      assert.equal(vehicleList.data.traccar_configured, true);
      assert.equal(vehicleList.data.traccar_worker_enabled, false);
      assert.equal(JSON.stringify(vehicleList.data).includes(traccarToken), false);
      assert.equal((await api('POST', '/api/vehicles/traccar-sync', {}, 'auditor')).status, 403);
      assert.equal(traccarRequests, 0, 'Auditor request reached the fake Traccar API.');
      r = await api('POST', '/api/vehicles/traccar-sync', {}, 'veh.head');
      assert.equal(r.status, 200, r.data.error);
      assert.equal(r.data.synced, 1);
      assert.equal(traccarRequests, 2);
      const trackedPosition = await db.prepare("SELECT * FROM vehicle_positions WHERE vehicle_id=? AND source='traccar' ORDER BY id DESC LIMIT 1").get(vehId);
      assert.equal(trackedPosition.lat, 31.52);
      assert.equal(trackedPosition.speed_kph, 18.52);
      assert.equal(JSON.stringify(r.data).includes(traccarToken), false);
      const { intervalFromEnv, isWorkerEnabled, startWorker, tickOnce } = traccarWorkerTest;
      assert.equal(isWorkerEnabled({}), false);
      assert.equal(intervalFromEnv({}), 300000);
      assert.throws(() => intervalFromEnv({ TRACCAR_SYNC_WORKER_INTERVAL_MS: 'invalid' }), /must be between/);
      let workerTicks = 0;
      let workerClosed = false;
      const worker = startWorker({
        env: { TRACCAR_SYNC_WORKER_ENABLED: '1', TRACCAR_SYNC_WORKER_INTERVAL_MS: '1000' },
        tick: async () => { workerTicks++; return { synced: 1 }; },
        logger: { log() {}, error() {} },
        closeDb: () => { workerClosed = true; },
      });
      assert.equal(workerTicks, 1);
      await worker.stop();
      assert.equal(workerTicks, 1);
      assert.equal(workerClosed, true);
      const tickResult = await tickOnce();
      assert.equal(tickResult.synced, 1);
      const workerPosition = await db.prepare("SELECT recorded_by FROM vehicle_positions WHERE vehicle_id=? AND source='traccar' ORDER BY id DESC LIMIT 1").get(vehId);
      assert.equal(workerPosition.recorded_by, null);
      const syncAudit = await db.prepare("SELECT user_id FROM audit_log WHERE action='traccar_sync' ORDER BY id DESC LIMIT 1").get();
      assert.equal(syncAudit.user_id, null);
    } finally {
      await new Promise((resolve) => mockTraccarServer.close(resolve));
    }
    process.env.TRACCAR_URL = `http://127.0.0.1:${traccarPort}`;
    process.env.TRACCAR_TOKEN = traccarToken;
    try {
      r = await api('POST', '/api/vehicles/traccar-sync', {}, 'veh.head');
      assert.equal(r.status, 503);
      assert.equal(r.data.error, 'Traccar service is unavailable');
      assert.equal(JSON.stringify(r.data).includes(traccarToken), false);
      await assert.rejects(traccarWorkerTest.tickOnce(), { code: 'unavailable' });
    } finally {
      delete process.env.TRACCAR_URL;
      delete process.env.TRACCAR_TOKEN;
      delete process.env.TRACCAR_SYNC_WORKER_INTERVAL_MS;
    }
    ok('Traccar env-only setup, auditor denial, loopback manual/worker ticks, and safe unconfigured/unreachable handling');

    await api('POST', '/api/vehicles/geofences', { name: 'Campus Gate', center_lat: 31.5204, center_lng: 74.3587, radius_m: 500 }, 'veh.head');
    r = await api('POST', `/api/vehicles/${vehId}/position`, { lat: 31.5205, lng: 74.3588, speed_kph: 20 }, 'driver1');
    assert.equal(r.status, 201); assert.equal(r.data.geofence_breaches.length, 0);
    r = await api('POST', `/api/vehicles/${vehId}/position`, { lat: 31.5800, lng: 74.4000, speed_kph: 60 }, 'driver1');
    assert.equal(r.status, 201); assert.equal(r.data.geofence_breaches.length, 1);
    const vehicleTrail = (await api('GET', `/api/vehicles/${vehId}/trail`, null, 'driver1')).data.points;
    assert.equal(vehicleTrail.filter((point) => point.source === 'app').length, 2);
    const trip = { vehicle_id: vehId, route_name: 'Morning Loop', start_km: 4800, end_km: 9900 };
    assert.equal((await api('POST', '/api/vehicles/trips', { ...trip, started_at: 'not-a-date' }, 'driver1')).status, 400);
    assert.equal((await api('POST', '/api/vehicles/trips', { ...trip, fuel_cost: 'not-a-number' }, 'driver1')).status, 400);
    r = await api('POST', '/api/vehicles/trips', { vehicle_id: vehId, route_name: 'Morning Loop', start_km: 4800, end_km: 9900, fuel_litres: 55, fuel_cost: 15000 }, 'driver1');
    assert.equal(r.status, 201); assert(r.data.service_task_id);
    r = await api('POST', '/api/vehicles/maintenance', { vehicle_id: vehId, service_type: '5000km Service', odometer_km: 9900, cost: 12000 }, 'veh.head');
    assert.equal(r.status, 201);
    ok('Vehicular GPS positions, geofence breach, trail replay, trip odometer auto-service task, maintenance and expiry alerts');

    // Phase F1: Clerical template, versioned PDF review/issue and dispatch diary.
    const clericalDept = depts.find((department) => department.code === 'CLER');
    const templatePayload = {
      code: 'OUTGOING_LETTER',
      name: 'Outgoing letter',
      description: 'Standard outgoing correspondence',
      fields: [
        { key: 'recipient', label: 'Recipient', type: 'text', required: true, max_length: 120 },
        { key: 'subject', label: 'Subject', type: 'text', required: true, max_length: 120 },
        { key: 'body', label: 'Body', type: 'textarea', required: true, max_length: 1000 },
      ],
      body: 'Dear {{recipient}},\n\nSubject: {{subject}}\n\n{{body}}',
    };
    assert.equal((await api('POST', '/api/clerical/templates', templatePayload, 'clerk1')).status, 403);
    assert.equal((await api('POST', '/api/clerical/templates', templatePayload, 'auditor')).status, 403);
    assert.equal((await api('GET', '/api/clerical/templates', null, 'tech.head')).status, 403);
    r = await api('POST', '/api/clerical/templates', templatePayload, 'cler.head');
    assert.equal(r.status, 201); const clericalTemplateId = r.data.id;
    assert.equal((await api('POST', '/api/clerical/templates', templatePayload, 'cler.head')).status, 409);
    const templateList = await api('GET', '/api/clerical/templates', null, 'clerk1');
    assert.equal(templateList.status, 200); assert(templateList.data.rows.some((item) => item.id === clericalTemplateId));
    const docPayload = {
      template_id: clericalTemplateId,
      reference_no: 'OUT-2026-001',
      title: 'Reply to campus request',
      data: { recipient: 'Campus Office', subject: 'Maintenance schedule', body: 'The schedule is attached.' },
    };
    assert.equal((await api('POST', '/api/clerical/documents', { ...docPayload, data: {} }, 'clerk1')).status, 400);
    r = await api('POST', '/api/clerical/documents', docPayload, 'clerk1');
    assert.equal(r.status, 201); const clericalDocId = r.data.id;
    assert.equal(r.data.status, 'draft'); assert.equal(r.data.version.version, 1);
    assert.equal((await api('GET', '/api/clerical/documents', null, 'tech.head')).status, 403);
    assert.equal((await api('GET', `/api/clerical/documents/${clericalDocId}`, null, 'tech.head')).status, 403);
    assert.equal((await api('POST', `/api/clerical/documents/${clericalDocId}/submit`, {}, 'clerk1')).status, 400);
    assert.equal((await api('POST', `/api/clerical/documents/${clericalDocId}/pdf`, { data_url: 'data:application/pdf;base64,Zm9v' }, 'clerk1')).status, 400);
    const pdfDataUrl = `data:application/pdf;base64,${Buffer.from('%PDF-1.4\nECMS smoke test PDF\n%%EOF').toString('base64')}`;
    assert.equal((await api('POST', `/api/clerical/documents/${clericalDocId}/pdf`, { data_url: pdfDataUrl }, 'clerk1')).status, 201);
    let pdfResponse = await fetch(base + `/api/clerical/documents/${clericalDocId}/pdf`, { headers: { Authorization: 'Bearer ' + tokens.clerk1 } });
    assert.equal(pdfResponse.status, 200); assert.match(pdfResponse.headers.get('content-type'), /application\/pdf/);
    const originalPdf = Buffer.from(await pdfResponse.arrayBuffer());
    assert.equal((await api('POST', `/api/clerical/documents/${clericalDocId}/submit`, {}, 'clerk1')).status, 200);
    assert.equal((await api('PUT', `/api/clerical/documents/${clericalDocId}`, { ...docPayload, data: docPayload.data }, 'clerk1')).status, 409);
    assert.equal((await api('POST', `/api/clerical/documents/${clericalDocId}/decision`, { decision: 'approved' }, 'auditor')).status, 403);
    assert.equal((await api('POST', `/api/clerical/documents/${clericalDocId}/decision`, { decision: 'approved' }, 'clerk1')).status, 403);
    assert.equal((await api('POST', `/api/clerical/documents/${clericalDocId}/decision`, { decision: 'returned' }, 'cler.head')).status, 400);
    r = await api('POST', `/api/clerical/documents/${clericalDocId}/decision`, { decision: 'returned', note: 'Correct the reference text' }, 'cler.head');
    assert.equal(r.status, 200); assert.equal(r.data.status, 'returned');
    r = await api('PUT', `/api/clerical/documents/${clericalDocId}`, { reference_no: 'OUT-2026-001', title: 'Updated reply', data: docPayload.data }, 'clerk1');
    assert.equal(r.status, 200); assert.equal(r.data.current_version, 2); assert.equal(r.data.version.has_pdf, false);
    assert.equal((await api('POST', `/api/clerical/documents/${clericalDocId}/pdf`, { data_url: pdfDataUrl }, 'clerk1')).status, 201);
    assert.equal((await api('POST', `/api/clerical/documents/${clericalDocId}/submit`, {}, 'clerk1')).status, 200);
    assert.equal((await api('POST', `/api/clerical/documents/${clericalDocId}/decision`, { decision: 'approved' }, 'cler.head')).status, 200);
    r = await api('POST', `/api/clerical/documents/${clericalDocId}/issue`, {}, 'cler.head');
    assert.equal(r.status, 200); assert.equal(r.data.status, 'issued');
    assert.equal((await api('POST', `/api/clerical/documents/${clericalDocId}/issue`, {}, 'cler.head')).status, 409);
    assert.equal((await api('PUT', `/api/clerical/documents/${clericalDocId}`, { reference_no: 'OUT-2026-001', title: 'No longer editable', data: docPayload.data }, 'clerk1')).status, 409);
    pdfResponse = await fetch(base + `/api/clerical/documents/${clericalDocId}/pdf`, { headers: { Authorization: 'Bearer ' + tokens.clerk1 } });
    assert.deepEqual(Buffer.from(await pdfResponse.arrayBuffer()), originalPdf);
    const versionDir = path.join(privateDocumentDir, String(clericalDept.id), String(clericalDocId), '2');
    const [storedPdfName] = await fs.promises.readdir(versionDir);
    await fs.promises.appendFile(path.join(versionDir, storedPdfName), 'tampered');
    const originalConsoleError = console.error;
    let pdfIntegrityErrorLogCount = 0;
    console.error = (...args) => {
      if (args[0] === 'Unhandled server error' && args[1]?.path === `/api/clerical/documents/${clericalDocId}/pdf`) {
        pdfIntegrityErrorLogCount += 1;
        return;
      }
      originalConsoleError(...args);
    };
    try {
      assert.equal((await api('GET', `/api/clerical/documents/${clericalDocId}/pdf`, null, 'clerk1')).status, 500);
    } finally {
      console.error = originalConsoleError;
    }
    assert.equal(pdfIntegrityErrorLogCount, 1, 'Expected exactly one PDF integrity error log');
    const clericalDetail = await api('GET', `/api/clerical/documents/${clericalDocId}`, null, 'cler.head');
    assert(clericalDetail.data.events.some((event) => event.event_type === 'issued'));
    ok('Clerical templates, role/dept access, PDF validation and integrity, versioned review/return/issue locking');

    const dispatchPayload = {
      direction: 'incoming', reference_no: 'IN-2026-001', subject: 'Request for maintenance',
      sender: 'Campus Office', recipient: 'Clerical Desk', due_date: new Date().toISOString().slice(0, 10),
    };
    assert.equal((await api('POST', '/api/clerical/dispatch', dispatchPayload, 'auditor')).status, 403);
    assert.equal((await api('POST', '/api/clerical/dispatch', { ...dispatchPayload, due_date: '2026-99-99' }, 'clerk1')).status, 400);
    r = await api('POST', '/api/clerical/dispatch', dispatchPayload, 'clerk1');
    assert.equal(r.status, 201); const dispatchId = r.data.id;
    assert.equal((await api('POST', '/api/clerical/dispatch', dispatchPayload, 'clerk1')).status, 409);
    assert.equal((await api('PUT', `/api/clerical/dispatch/${dispatchId}`, { status: 'in_progress' }, 'clerk1')).status, 403);
    assert.equal((await api('PUT', `/api/clerical/dispatch/${dispatchId}`, { status: 'invalid' }, 'cler.head')).status, 400);
    const clerkUser = (await api('GET', `/api/users?dept=${clericalDept.id}`, null, 'cler.head')).data.find((user) => user.username === 'clerk1');
    r = await api('PUT', `/api/clerical/dispatch/${dispatchId}`, { status: 'in_progress', assigned_to: clerkUser.id }, 'cler.head');
    assert.equal(r.status, 200); assert.equal(r.data.status, 'in_progress');
    assert.equal((await api('GET', '/api/clerical/dispatch', null, 'tech.head')).status, 403);
    ok('Clerical diary/dispatch validation, assignment, status permissions and department isolation');

    // Phase F2: Accounts, double-entry documents, period controls, and payroll.
    const accountsDept = depts.find((department) => department.code === 'ACC');
    assert.equal((await api('GET', '/api/accounts/chart', null, 'tech.head')).status, 403);
    assert.equal((await api('GET', '/api/accounts/payroll/profiles', null, 'itadmin')).status, 403);
    assert.equal((await api('POST', '/api/accounts/chart', { code: 'CASH', name: 'Cash', account_type: 'asset' }, 'auditor')).status, 403);
    assert.equal((await api('POST', '/api/accounts/chart', { code: 'CASH', name: 'Cash', account_type: 'asset' }, 'acct1')).status, 403);
    assert.equal((await api('GET', '/api/accounts/payroll/profiles', null, 'auditor')).status, 200);
    const chartEntries = {};
    for (const [code, name, account_type] of [
      ['CASH', 'Cash', 'asset'],
      ['PAYABLE', 'Salaries payable', 'liability'],
      ['SALARY', 'Salary expense', 'expense'],
      ['DEDUCTIONS', 'Payroll deductions', 'liability'],
    ]) {
      r = await api('POST', '/api/accounts/chart', { code, name, account_type }, 'acc.head');
      assert.equal(r.status, 201); chartEntries[code] = r.data;
    }
    assert.equal((await api('POST', '/api/accounts/chart', { code: 'CASH', name: 'Duplicate cash', account_type: 'asset' }, 'acc.head')).status, 409);

    const december = '2026-12';
    const balancedLines = [
      { account_id: chartEntries.SALARY.id, description: 'Monthly expense', debit_amount: '1200.00', credit_amount: '0' },
      { account_id: chartEntries.PAYABLE.id, description: 'Payable', debit_amount: '0', credit_amount: '1200.00' },
    ];
    r = await api('POST', '/api/accounts/documents', {
      doc_type: 'journal', reference_no: 'JRN-2026-12-001', document_date: '2026-12-20',
      counterparty: 'Payroll test', memo: 'Balanced journal', lines: balancedLines,
    }, 'acct1');
    assert.equal(r.status, 201); const journalId = r.data.id;
    assert.equal((await api('GET', `/api/accounts/documents/${journalId}`, null, 'tech.head')).status, 403);
    assert.equal((await api('GET', `/api/accounts/documents/${journalId}`, null, 'auditor')).status, 200);
    assert.equal((await api('POST', `/api/accounts/documents/${journalId}/decision`, { decision: 'approved' }, 'acct1')).status, 403);
    let balance = await api('GET', '/api/accounts/trial-balance?from=2026-12-01&to=2026-12-31', null, 'acc.head');
    assert.equal(balance.status, 200);
    assert.equal(balance.data.totals.debit_minor, 0); assert.equal(balance.data.totals.credit_minor, 0);
    assert.equal((await api('POST', `/api/accounts/documents/${journalId}/submit`, {}, 'acct1')).status, 200);
    assert.equal((await api('POST', `/api/accounts/documents/${journalId}/decision`, { decision: 'approved' }, 'acct1')).status, 403);
    assert.equal((await api('POST', `/api/accounts/documents/${journalId}/decision`, { decision: 'approved' }, 'acc.head')).status, 200);
    r = await api('POST', `/api/accounts/documents/${journalId}/post`, {}, 'acc.head');
    assert.equal(r.status, 200); assert.equal(r.data.status, 'posted');
    balance = await api('GET', '/api/accounts/trial-balance?from=2026-12-01&to=2026-12-31', null, 'acc.head');
    assert.equal(balance.data.totals.debit_minor, 120000); assert.equal(balance.data.totals.credit_minor, 120000);
    r = await api('POST', `/api/accounts/documents/${journalId}/reverse`, { reference_no: 'REV-2026-12-001', document_date: '2026-12-21' }, 'acc.head');
    assert.equal(r.status, 201); const reversalId = r.data.id;
    assert.equal(r.data.reversal_of, journalId);
    assert.equal((await api('GET', `/api/accounts/documents/${journalId}`, null, 'acc.head')).data.reversal_of, null);
    assert.equal((await api('POST', `/api/accounts/documents/${journalId}/reverse`, { reference_no: 'REV-2026-12-002', document_date: '2026-12-21' }, 'acc.head')).status, 409);
    assert.equal((await api('POST', `/api/accounts/documents/${reversalId}/submit`, {}, 'acc.head')).status, 200);
    assert.equal((await api('POST', `/api/accounts/documents/${reversalId}/decision`, { decision: 'approved' }, 'owner')).status, 200);
    assert.equal((await api('POST', `/api/accounts/documents/${reversalId}/post`, {}, 'owner')).status, 200);
    const reversedJournal = await api('GET', `/api/accounts/documents/${journalId}`, null, 'acc.head');
    assert.equal(reversedJournal.data.reversed_by, reversalId);

    r = await api('POST', '/api/accounts/documents', {
      doc_type: 'voucher', reference_no: 'VCH-2027-001', document_date: '2027-01-15',
      lines: [
        { account_id: chartEntries.SALARY.id, debit_amount: '100.00', credit_amount: '0' },
        { account_id: chartEntries.PAYABLE.id, debit_amount: '0', credit_amount: '50.00' },
      ],
    }, 'acct1');
    assert.equal(r.status, 201);
    assert.equal((await api('POST', `/api/accounts/documents/${r.data.id}/submit`, {}, 'acct1')).status, 400);
    r = await api('POST', '/api/accounts/documents', {
      doc_type: 'journal', reference_no: 'JRN-MAKER-2027-001', document_date: '2027-02-15',
      lines: balancedLines,
    }, 'acc.head');
    assert.equal(r.status, 201);
    assert.equal((await api('POST', `/api/accounts/documents/${r.data.id}/submit`, {}, 'acc.head')).status, 200);
    assert.equal((await api('POST', `/api/accounts/documents/${r.data.id}/decision`, { decision: 'approved' }, 'acc.head')).status, 403);

    const acctUser = (await api('GET', `/api/users?dept=${accountsDept.id}`, null, 'acc.head')).data.find((user) => user.username === 'acct1');
    assert(acctUser);
    assert.equal((await api('PUT', `/api/accounts/payroll/profiles/${acctUser.id}`, { monthly_salary: '2000.00' }, 'acc.head')).status, 200);
    assert.equal((await api('PUT', `/api/accounts/payroll/profiles/${elec.id}`, { monthly_salary: '1500.00' }, 'acc.head')).status, 200);
    assert.equal((await api('PUT', `/api/accounts/payroll/profiles/${elec.id}`, { monthly_salary: '0' }, 'acc.head')).status, 400);
    const payrollMonthDate = new Date();
    payrollMonthDate.setDate(1);
    payrollMonthDate.setMonth(payrollMonthDate.getMonth() - 1);
    const payrollMonth = `${payrollMonthDate.getFullYear()}-${String(payrollMonthDate.getMonth() + 1).padStart(2, '0')}`;
    const leaveDate = `${payrollMonth}-03`;
    const absenceDate = `${payrollMonth}-04`;
    const approvedPayrollLeave = await api('POST', '/api/leave', {
      leave_type: 'annual', starts_on: leaveDate, ends_on: leaveDate, reason: 'Payroll absence test',
    }, 'tech.elec');
    assert.equal(approvedPayrollLeave.status, 201);
    assert.equal((await api('POST', `/api/leave/${approvedPayrollLeave.data.id}/decision`, { decision: 'approved' }, 'tech.sup')).status, 200);
    const absenceBefore = await api('GET', `/api/accounts/payroll/absence-summary?month=${payrollMonth}`, null, 'acc.head');
    const priorEmployeeAbsence = absenceBefore.data.rows.find((row) => row.employee_id === elec.id);
    assert.equal((await api('POST', '/api/roster', { user_id: elec.id, shift_id: shiftId, shift_date: leaveDate, post: 'Finance coverage' }, 'tech.sup')).status, 201);
    assert.equal((await api('POST', '/api/roster', { user_id: elec.id, shift_id: shiftId, shift_date: absenceDate, post: 'Finance coverage' }, 'tech.sup')).status, 201);
    const absence = await api('GET', `/api/accounts/payroll/absence-summary?month=${payrollMonth}`, null, 'acc.head');
    const employeeAbsence = absence.data.rows.find((row) => row.employee_id === elec.id);
    assert.equal(employeeAbsence.approved_leave_days, priorEmployeeAbsence.approved_leave_days + 1);
    assert.equal(employeeAbsence.absence_days, priorEmployeeAbsence.absence_days + 1);
    assert.equal(employeeAbsence.scheduled_days, priorEmployeeAbsence.scheduled_days + 1);
    r = await api('POST', '/api/accounts/payroll/runs', {
      month: payrollMonth, expense_account_id: chartEntries.SALARY.id,
      payable_account_id: chartEntries.PAYABLE.id, deductions_account_id: chartEntries.DEDUCTIONS.id,
    }, 'acct1');
    assert.equal(r.status, 201); const payrunId = r.data.id;
    assert.equal(r.data.items.find((item) => item.employee_id === elec.id).net_minor, 150000);
    assert.equal(r.data.items.find((item) => item.employee_id === elec.id).absence_days, employeeAbsence.absence_days);
    assert.equal((await api('POST', '/api/accounts/payroll/runs', {
      month: payrollMonth, expense_account_id: chartEntries.SALARY.id,
      payable_account_id: chartEntries.PAYABLE.id,
    }, 'acct1')).status, 409);
    assert.equal((await api('PUT', `/api/accounts/payroll/runs/${payrunId}/items/${elec.id}`, {
      allowance_amount: '100.00', deduction_amount: '50.00', adjustment_note: 'Approved manual adjustment',
    }, 'acct1')).status, 200);
    r = await api('GET', `/api/accounts/payroll/runs/${payrunId}`, null, 'acct1');
    assert.equal(r.data.items.find((item) => item.employee_id === elec.id).net_minor, 155000);
    assert.equal((await api('PUT', `/api/accounts/payroll/runs/${payrunId}/items/${elec.id}`, {
      allowance_amount: '0', deduction_amount: '5000',
    }, 'acct1')).status, 400);
    assert.equal((await api('POST', `/api/accounts/payroll/runs/${payrunId}/submit`, {}, 'acct1')).status, 200);
    assert.equal((await api('POST', `/api/accounts/payroll/runs/${payrunId}/decision`, { decision: 'approved' }, 'acct1')).status, 403);
    assert.equal((await api('POST', `/api/accounts/payroll/runs/${payrunId}/decision`, { decision: 'approved' }, 'acc.head')).status, 200);
    r = await api('POST', `/api/accounts/payroll/runs/${payrunId}/post`, {}, 'acc.head');
    assert.equal(r.status, 200); assert.equal(r.data.status, 'posted');
    const payrollLedger = await api('GET', `/api/accounts/documents/${r.data.accounting_document_id}`, null, 'acc.head');
    assert.equal(payrollLedger.data.doc_type, 'payroll');
    assert.equal(payrollLedger.data.totals.debits, payrollLedger.data.totals.credits);
    assert.equal((await api('GET', `/api/accounts/payroll/runs/${payrunId}`, null, 'tech.head')).status, 403);

    const decemberPeriod = (await api('GET', '/api/accounts/periods', null, 'acc.head')).data.rows.find((period) => period.starts_on === '2026-12-01');
    assert(decemberPeriod);
    assert.equal((await api('POST', `/api/accounts/periods/${decemberPeriod.id}/close`, {}, 'acc.head')).status, 200);
    assert.equal((await api('POST', '/api/accounts/documents', {
      doc_type: 'journal', reference_no: 'JRN-CLOSED-001', document_date: '2026-12-22', lines: balancedLines,
    }, 'acct1')).status, 409);
    ok('Accounts double-entry, authorization, maker-checker, posted-only trial balance, reversals, payroll absences/adjustments and closed periods');

    await require('./route-coverage.test').run({ api, tokens, db, balancedLines });
    await require('./chat-migration-readiness.test').run({
      base, api, db, tokens, boardId: board.id, taskId, proofId,
    });
    require('./shutdown.test').run();

    console.log('\nALL TESTS PASSED');
    sock.close();
  } catch (e) { console.error('\nFAILED:', e.stack || e.message); process.exitCode = 1; }
  server.close(); await fs.promises.rm(proofDir, { recursive: true, force: true }); await fs.promises.rm(privateDocumentDir, { recursive: true, force: true }); await fs.promises.rm(privateFieldFileDir, { recursive: true, force: true }); setTimeout(() => process.exit(process.exitCode || 0), 100);
})();
