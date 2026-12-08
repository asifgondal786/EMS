'use strict';

const assert = require('node:assert/strict');

function expectOk(result, label) {
  assert([200, 201].includes(result.status), `${label}: expected success, got ${result.status}: ${result.data.error || ''}`);
  return result;
}

function expectDenied(result, label) {
  assert([401, 403, 404].includes(result.status), `${label}: expected authorization denial, got ${result.status}`);
}

async function run({ api, tokens, db, balancedLines }) {
  const departments = await db.prepare('SELECT id,code FROM departments').all();
  const dept = Object.fromEntries(departments.map((row) => [row.code, row.id]));
  const user = async (username) => db.prepare('SELECT id FROM users WHERE username=?').get(username);
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;

  let response = await api('POST', '/api/auth/login', { username: 'tech.plumb', password: 'ecms123' });
  expectOk(response, 'POST /api/auth/login for refresh fixture');
  const initialCookie = (response.setCookie || '').split(';')[0];
  assert(initialCookie.startsWith('ecms_refresh='));
  response = await api('POST', '/api/auth/refresh', {}, null, { Cookie: initialCookie });
  expectOk(response, 'POST /api/auth/refresh');
  const rotatedCookie = (response.setCookie || '').split(';')[0];
  assert(rotatedCookie.startsWith('ecms_refresh='));
  assert.equal((await api('POST', '/api/auth/refresh', {}, null)).status, 401);
  expectOk(await api('POST', '/api/auth/logout', {}, null, { Cookie: rotatedCookie }), 'POST /api/auth/logout');
  expectOk(await api('POST', '/api/auth/logout', {}, null), 'POST /api/auth/logout without a cookie');

  response = await api('POST', '/api/auth/change-password', {
    current_password: 'incorrect-password',
    new_password: 'Route-Coverage-New-2026',
  }, 'tech.elec');
  assert.equal(response.status, 400);
  response = await api('POST', '/api/auth/change-password', {
    current_password: 'ecms123',
    new_password: 'Route-Coverage-New-2026',
  }, 'tech.elec');
  expectOk(response, 'POST /api/auth/change-password');
  tokens['tech.elec'] = response.data.token;

  const account = await api('POST', '/api/accounts/chart', {
    code: `RC${suffix}`, name: 'Route coverage asset', account_type: 'asset',
  }, 'acc.head');
  expectOk(account, 'POST /api/accounts/chart fixture');
  expectDenied(await api('PUT', `/api/accounts/chart/${account.data.id}`, { name: 'Denied update' }, 'tech.head'), 'PUT /api/accounts/chart/:id wrong department');
  expectOk(await api('PUT', `/api/accounts/chart/${account.data.id}`, { name: 'Route coverage asset updated' }, 'acc.head'), 'PUT /api/accounts/chart/:id');
  expectOk(await api('GET', '/api/accounts/documents', null, 'acc.head'), 'GET /api/accounts/documents');
  expectDenied(await api('GET', '/api/accounts/documents', null, 'tech.head'), 'GET /api/accounts/documents wrong department');
  assert(Array.isArray((await api('GET', '/api/accounts/payroll/runs', null, 'acc.head')).data.rows));
  expectDenied(await api('GET', '/api/accounts/payroll/runs', null, 'tech.head'), 'GET /api/accounts/payroll/runs wrong department');

  const document = await api('POST', '/api/accounts/documents', {
    doc_type: 'journal',
    reference_no: `ROUTE-COVERAGE-${suffix}`,
    document_date: '2099-01-15',
    lines: balancedLines,
  }, 'acct1');
  expectOk(document, 'POST /api/accounts/documents fixture');
  expectDenied(await api('PUT', `/api/accounts/documents/${document.data.id}`, { document_date: '2099-01-15', lines: balancedLines }, 'tech.head'), 'PUT /api/accounts/documents/:id wrong department');
  expectOk(await api('PUT', `/api/accounts/documents/${document.data.id}`, {
    document_date: '2099-01-15', memo: 'Route coverage update', lines: balancedLines,
  }, 'acct1'), 'PUT /api/accounts/documents/:id');
  const employee = await user('tech.elec');
  expectOk(await api('PUT', `/api/accounts/payroll/profiles/${employee.id}`, { monthly_salary: '1234.56' }, 'acc.head'), 'PUT /api/accounts/payroll/profiles/:userId fixture');
  expectDenied(await api('POST', `/api/accounts/payroll/profiles/${employee.id}/archive`, {}, 'tech.head'), 'POST /api/accounts/payroll/profiles/:userId/archive wrong department');
  expectOk(await api('POST', `/api/accounts/payroll/profiles/${employee.id}/archive`, {}, 'acc.head'), 'POST /api/accounts/payroll/profiles/:userId/archive');

  const noticeChannel = await db.prepare('SELECT id FROM channels WHERE department_id=? ORDER BY id LIMIT 1').get(dept.TECH);
  assert(noticeChannel, 'seeded Technical chat channel exists');
  response = await api('POST', `/api/channels/${noticeChannel.id}/messages`, { kind: 'notice', body: 'Route coverage notice' }, 'tech.head');
  expectOk(response, 'POST /api/channels/:id/messages notice fixture');
  expectOk(await api('GET', `/api/messages/${response.data.id}/acks`, null, 'tech.head'), 'GET /api/messages/:id/acks');
  expectDenied(await api('GET', `/api/messages/${response.data.id}/acks`, null, 'ssr.head'), 'GET /api/messages/:id/acks wrong department');

  const templateInput = {
    code: `ROUTE_COVERAGE_${suffix}`,
    name: 'Route coverage template',
    fields: [{ key: 'subject', label: 'Subject', type: 'text', required: true, max_length: 120 }],
    body: 'Subject: {{subject}}',
  };
  response = await api('POST', '/api/clerical/templates', templateInput, 'cler.head');
  expectOk(response, 'POST /api/clerical/templates fixture');
  const templateId = response.data.id;
  expectDenied(await api('PUT', `/api/clerical/templates/${templateId}`, { ...templateInput, name: 'Denied template update' }, 'tech.head'), 'PUT /api/clerical/templates/:id wrong department');
  expectOk(await api('PUT', `/api/clerical/templates/${templateId}`, { ...templateInput, name: 'Updated route coverage template' }, 'cler.head'), 'PUT /api/clerical/templates/:id');
  expectDenied(await api('POST', `/api/clerical/templates/${templateId}/archive`, {}, 'tech.head'), 'POST /api/clerical/templates/:id/archive wrong department');
  expectOk(await api('POST', `/api/clerical/templates/${templateId}/archive`, {}, 'cler.head'), 'POST /api/clerical/templates/:id/archive');

  const presetCode = `routecov-preset-${suffix}`;
  const presetId = 'tradesman-job-card';
  expectDenied(await api('POST', `/api/register-presets/${presetId}/apply`, {
    department_id: dept.TECH, code: `${presetCode}-denied`,
  }, 'tech.elec'), 'POST /api/register-presets/:id/apply wrong role');
  response = await api('POST', `/api/register-presets/${presetId}/apply`, {
    department_id: dept.TECH, code: presetCode,
  }, 'tech.head');
  expectOk(response, 'POST /api/register-presets/:id/apply');

  response = await api('POST', '/api/record-types', {
    department_id: dept.TECH,
    code: `routecov-register-${suffix}`,
    name: 'Route coverage register',
    title_field_key: 'coverage_name',
  }, 'tech.head');
  expectOk(response, 'POST /api/record-types fixture');
  const recordTypeId = response.data.id;
  response = await api('POST', '/api/fields', {
    department_id: dept.TECH, scope: 'record', record_type_id: recordTypeId,
    key: 'coverage_name', label: 'Coverage name', type: 'text',
  }, 'tech.head');
  expectOk(response, 'POST /api/fields fixture');
  const fieldId = response.data.id;
  expectDenied(await api('POST', '/api/fields/reorder', { ids: [fieldId] }, 'tech.elec'), 'POST /api/fields/reorder wrong role');
  expectOk(await api('POST', '/api/fields/reorder', { ids: [fieldId] }, 'tech.head'), 'POST /api/fields/reorder');
  expectOk(await api('GET', `/api/fields/${fieldId}/usage`, null, 'tech.head'), 'GET /api/fields/:id/usage');
  expectDenied(await api('GET', `/api/fields/${fieldId}/usage`, null, 'ssr.head'), 'GET /api/fields/:id/usage wrong department');
  expectDenied(await api('POST', `/api/fields/${fieldId}/archive`, {}, 'tech.elec'), 'POST /api/fields/:id/archive wrong role');
  expectOk(await api('POST', `/api/fields/${fieldId}/archive`, {}, 'tech.head'), 'POST /api/fields/:id/archive');
  expectDenied(await api('POST', `/api/fields/${fieldId}/restore`, {}, 'tech.elec'), 'POST /api/fields/:id/restore wrong role');
  expectOk(await api('POST', `/api/fields/${fieldId}/restore`, {}, 'tech.head'), 'POST /api/fields/:id/restore');

  const trade = await api('POST', '/api/trades', {
    department_id: dept.TECH, name: `Route coverage trade ${suffix}`,
  }, 'tech.head');
  expectOk(trade, 'POST /api/trades fixture');
  expectDenied(await api('DELETE', `/api/trades/${trade.data.id}`, null, 'tech.elec'), 'DELETE /api/trades/:id wrong role');
  expectOk(await api('DELETE', `/api/trades/${trade.data.id}`, null, 'tech.head'), 'DELETE /api/trades/:id');

  response = await api('POST', `/api/record-types/${recordTypeId}/clone`, {
    name: 'Route coverage clone', code: `routecov-clone-${suffix}`,
  }, 'tech.head');
  expectOk(response, 'POST /api/record-types/:id/clone');
  const cloneId = response.data.id;
  expectDenied(await api('PUT', `/api/record-types/${cloneId}`, { name: 'Denied clone update' }, 'tech.elec'), 'PUT /api/record-types/:id wrong role');
  expectOk(await api('PUT', `/api/record-types/${cloneId}`, { name: 'Updated route coverage clone' }, 'tech.head'), 'PUT /api/record-types/:id');
  expectDenied(await api('DELETE', `/api/record-types/${cloneId}`, null, 'tech.elec'), 'DELETE /api/record-types/:id wrong role');
  expectOk(await api('DELETE', `/api/record-types/${cloneId}`, null, 'tech.head'), 'DELETE /api/record-types/:id');

  const record = await api('POST', '/api/records', {
    record_type_id: recordTypeId, data: { coverage_name: 'Route coverage record' },
  }, 'tech.head');
  expectOk(record, 'POST /api/records fixture');
  const recordId = record.data.id;
  expectOk(await api('GET', `/api/records/${recordId}`, null, 'tech.head'), 'GET /api/records/:id');
  expectDenied(await api('GET', `/api/records/${recordId}`, null, 'ssr.head'), 'GET /api/records/:id wrong department');
  expectOk(await api('GET', `/api/records/${recordId}/history`, null, 'tech.head'), 'GET /api/records/:id/history');
  expectDenied(await api('GET', `/api/records/${recordId}/history`, null, 'ssr.head'), 'GET /api/records/:id/history wrong department');
  expectOk(await api('GET', `/api/lookup/records?register=${recordTypeId}`, null, 'tech.head'), 'GET /api/lookup/records');
  expectDenied(await api('GET', `/api/lookup/records?register=${recordTypeId}`, null, 'ssr.head'), 'GET /api/lookup/records wrong department');
  expectOk(await api('GET', `/api/records/export?record_type=${recordTypeId}`, null, 'tech.head'), 'GET /api/records/export');
  expectDenied(await api('GET', `/api/records/export?record_type=${recordTypeId}`, null, 'ssr.head'), 'GET /api/records/export wrong department');
  expectOk(await api('DELETE', `/api/records/${recordId}`, null, 'tech.head'), 'DELETE /api/records/:id fixture');
  expectDenied(await api('POST', `/api/records/${recordId}/restore`, {}, 'ssr.head'), 'POST /api/records/:id/restore wrong department');
  expectOk(await api('POST', `/api/records/${recordId}/restore`, {}, 'tech.head'), 'POST /api/records/:id/restore');

  const rule = await db.prepare(`INSERT INTO rules
    (department_id,record_type_id,name,trigger,conditions,actions,active,created_by,updated_at)
    VALUES (?,?,?,'record_created','{}','[]',1,?,?)`)
    .run(dept.TECH, recordTypeId, `Route coverage rule ${suffix}`, (await user('tech.head')).id, new Date().toISOString());
  expectDenied(await api('DELETE', `/api/rules/${rule.lastInsertRowid}`, null, 'tech.elec'), 'DELETE /api/rules/:id wrong role');
  expectOk(await api('DELETE', `/api/rules/${rule.lastInsertRowid}`, null, 'tech.head'), 'DELETE /api/rules/:id');

  response = await api('POST', '/api/saved-views', {
    record_type_id: recordTypeId, name: `Route coverage view ${suffix}`, config: { columns: ['id'], filters: {}, sort: 'id' },
  }, 'tech.head');
  expectOk(response, 'POST /api/saved-views fixture');
  const savedViewId = response.data.id;
  expectDenied(await api('PUT', `/api/saved-views/${savedViewId}`, { name: 'Denied saved view' }, 'tech.elec'), 'PUT /api/saved-views/:id wrong role');
  expectOk(await api('PUT', `/api/saved-views/${savedViewId}`, { name: `Updated view ${suffix}` }, 'tech.head'), 'PUT /api/saved-views/:id');
  expectDenied(await api('DELETE', `/api/saved-views/${savedViewId}`, null, 'tech.elec'), 'DELETE /api/saved-views/:id wrong role');
  expectOk(await api('DELETE', `/api/saved-views/${savedViewId}`, null, 'tech.head'), 'DELETE /api/saved-views/:id');

  expectOk(await api('GET', `/api/eod/history?dept=${dept.TECH}`, null, 'tech.head'), 'GET /api/eod/history');
  expectDenied(await api('GET', `/api/eod/history?dept=${dept.TECH}`, null, 'ssr.head'), 'GET /api/eod/history wrong department');
  expectOk(await api('GET', '/api/security/incidents', null, 'sec.head'), 'GET /api/security/incidents');
  expectDenied(await api('GET', '/api/security/incidents', null, 'tech.head'), 'GET /api/security/incidents wrong department');
  expectOk(await api('GET', '/api/security/panic', null, 'sec.head'), 'GET /api/security/panic');
  expectDenied(await api('GET', '/api/security/panic', null, 'tech.head'), 'GET /api/security/panic wrong department');
  expectOk(await api('GET', '/api/security/gate-logs', null, 'sec.head'), 'GET /api/security/gate-logs');
  expectDenied(await api('GET', '/api/security/gate-logs', null, 'tech.head'), 'GET /api/security/gate-logs wrong department');
  expectOk(await api('GET', '/api/security/equipment', null, 'sec.head'), 'GET /api/security/equipment');
  expectDenied(await api('GET', '/api/security/equipment', null, 'tech.head'), 'GET /api/security/equipment wrong department');
  expectOk(await api('GET', '/api/ssr/exchange/call-logs', null, 'ssr.head'), 'GET /api/ssr/exchange/call-logs');
  expectDenied(await api('GET', '/api/ssr/exchange/call-logs', null, 'sec.head'), 'GET /api/ssr/exchange/call-logs wrong department');

  expectOk(await api('GET', '/api/supply/items', null, 'store1'), 'GET /api/supply/items');
  expectDenied(await api('GET', '/api/supply/items', null, 'tech.head'), 'GET /api/supply/items wrong department');
  expectOk(await api('GET', '/api/supply/indents', null, 'tech.head'), 'GET /api/supply/indents');
  assert.equal((await api('GET', '/api/supply/indents', null)).status, 401);
  expectOk(await api('GET', '/api/supply/stock-take', null, 'store1'), 'GET /api/supply/stock-take');
  expectDenied(await api('GET', '/api/supply/stock-take', null, 'tech.head'), 'GET /api/supply/stock-take wrong department');
  expectOk(await api('GET', '/api/tech/pm', null, 'tech.head'), 'GET /api/tech/pm');
  expectDenied(await api('GET', '/api/tech/pm', null, 'ssr.head'), 'GET /api/tech/pm wrong department');

  expectOk(await api('GET', '/api/vehicles', null, 'veh.head'), 'GET /api/vehicles');
  expectDenied(await api('GET', '/api/vehicles', null, 'tech.head'), 'GET /api/vehicles wrong department');
  expectOk(await api('GET', '/api/vehicles/geofences', null, 'veh.head'), 'GET /api/vehicles/geofences');
  expectDenied(await api('GET', '/api/vehicles/geofences', null, 'tech.head'), 'GET /api/vehicles/geofences wrong department');
  expectOk(await api('GET', '/api/vehicles/trips', null, 'veh.head'), 'GET /api/vehicles/trips');
  expectDenied(await api('GET', '/api/vehicles/trips', null, 'tech.head'), 'GET /api/vehicles/trips wrong department');
  expectOk(await api('GET', '/api/vehicles/maintenance', null, 'veh.head'), 'GET /api/vehicles/maintenance');
  expectDenied(await api('GET', '/api/vehicles/maintenance', null, 'tech.head'), 'GET /api/vehicles/maintenance wrong department');
  const realFetch = global.fetch;
  process.env.TRACCAR_URL = 'https://traccar.invalid';
  process.env.TRACCAR_TOKEN = 'local-test-token';
  global.fetch = async (input, options) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.startsWith('https://traccar.invalid/')) return new Response('[]', { status: 200 });
    return realFetch(input, options);
  };
  try {
    expectDenied(await api('POST', '/api/vehicles/traccar-sync', {}, 'driver1'), 'POST /api/vehicles/traccar-sync wrong role');
    response = await api('POST', '/api/vehicles/traccar-sync', {}, 'veh.head');
    expectOk(response, 'POST /api/vehicles/traccar-sync');
    assert.equal(response.data.synced, 0);
  } finally {
    global.fetch = realFetch;
    delete process.env.TRACCAR_URL;
    delete process.env.TRACCAR_TOKEN;
  }

  expectOk(await api('GET', `/api/shifts?dept=${dept.TECH}`, null, 'tech.head'), 'GET /api/shifts');
  expectDenied(await api('GET', `/api/shifts?dept=${dept.TECH}`, null, 'ssr.head'), 'GET /api/shifts wrong department');
  response = await api('POST', '/api/shifts', {
    department_id: dept.TECH, name: `Route coverage shift ${suffix}`, starts_at: '08:00', ends_at: '16:00',
  }, 'tech.head');
  expectOk(response, 'POST /api/shifts fixture');
  const roster = await api('POST', '/api/roster', {
    user_id: employee.id, shift_id: response.data.id, shift_date: '2099-01-15', post: 'Route coverage post',
  }, 'tech.head');
  expectOk(roster, 'POST /api/roster fixture');
  expectDenied(await api('DELETE', `/api/roster/${roster.data.id}`, null, 'tech.elec'), 'DELETE /api/roster/:id wrong role');
  expectOk(await api('DELETE', `/api/roster/${roster.data.id}`, null, 'tech.head'), 'DELETE /api/roster/:id');

  const securityRound = await api('POST', '/api/patrol/rounds', { department_id: dept.SEC }, 'sec.guard1');
  expectOk(securityRound, 'POST /api/patrol/rounds fixture');
  expectDenied(await api('POST', `/api/patrol/rounds/${securityRound.data.id}/cancel`, { reason: 'Wrong department' }, 'tech.head'), 'POST /api/patrol/rounds/:id/cancel wrong department');
  expectOk(await api('POST', `/api/patrol/rounds/${securityRound.data.id}/cancel`, { reason: 'Route coverage complete' }, 'sec.guard1'), 'POST /api/patrol/rounds/:id/cancel');

  const reset = await api('POST', `/api/users/${employee.id}/password-reset`, {
    temporary_password: 'Route-Reset-Password-2026',
  }, 'tech.head');
  expectOk(reset, 'POST /api/users/:id/password-reset');
  expectDenied(await api('POST', `/api/users/${employee.id}/password-reset`, {
    temporary_password: 'Denied-Reset-Password-2026',
  }, 'ssr.head'), 'POST /api/users/:id/password-reset wrong department');

  console.log('  PASS route coverage: every previously unmatched route has a successful request and applicable authorization denial.');
}

module.exports = { run };
