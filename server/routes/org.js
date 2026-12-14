// Login, departments, employees, trades.
const asyncRouter = require('../async-router');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const { db, now, audit, dialect } = require('../db');
const {
  auth, requireRole, seesAllDepts, canAccessDept, canManageDept, canConfigureDept, isManager,
  newSession, rotateRefreshToken, revokeRefreshToken, revokeUserSessions,
  readRefreshCookie, setRefreshCookie, clearRefreshCookie, OFFLINE_PIN_ROLES,
} = require('../auth');
const { isOnline, disconnectUser } = require('../realtime');
const {
  MODULE_KEYS,
  moduleSupportsDepartment,
  moduleSettingsForDepartment,
  departmentHasModule,
} = require('../department-modules');

const r = asyncRouter();
const ROLES = ['owner', 'head', 'supervisor', 'staff', 'field', 'auditor', 'itadmin'];
const departmentConflictError = 'A department with this code or name already exists';

async function findDepartmentConflict(code, name) {
  return db.prepare(`SELECT id,code,name,active FROM departments
    WHERE UPPER(TRIM(code))=? OR LOWER(TRIM(name))=LOWER(TRIM(?))
      OR (?='ADM' AND LOWER(TRIM(name))='admin')
    LIMIT 1`).get(code, name, code);
}

function departmentConflictResponse(department) {
  if (Number(department.active) !== 0) return { error: departmentConflictError };
  return {
    error: departmentConflictError,
    code: 'inactive_department_conflict',
    department: { id: department.id, code: department.code, name: department.name },
  };
}

r.post('/auth/login', async (req, res) => {
  const { username, password, pin } = req.body || {};
  const kioskLogin = pin !== undefined;
  if (String(username || '').length > 80 || String(password || '').length > 128 || String(pin || '').length > 8) return res.status(400).json({ error: 'Username, password or PIN is too long' });
  const u = await db.prepare('SELECT * FROM users WHERE username=? AND active=1').get(String(username || '').trim());
  const valid = u && (kioskLogin
    ? /^\d{6,8}$/.test(String(pin)) && u.kiosk_pin_hash && bcrypt.compareSync(String(pin), u.kiosk_pin_hash)
    : bcrypt.compareSync(String(password || ''), u.password_hash));
  if (!valid) return res.status(401).json({ error: kioskLogin ? 'Wrong employee ID or PIN' : 'Wrong username or password' });
  await audit(u.id, kioskLogin ? 'kiosk_login' : 'login', 'user', u.id);
  await revokeRefreshToken(readRefreshCookie(req));
  const session = await newSession(u, kioskLogin ? { maxAgeMs: 8 * 60 * 60 * 1000 } : undefined);
  setRefreshCookie(res, session.refreshToken, session.maxAgeMs);
  res.json({ token: session.token, user: publicUser(u) });
});

r.post('/auth/kiosk-pin', auth, async (req, res) => {
  const b = req.body || {};
  const current = String(b.current_password || '');
  const pin = String(b.pin || '');
  const user = await db.prepare('SELECT id, password_hash FROM users WHERE id=? AND active=1').get(req.user.id);
  if (!user || !bcrypt.compareSync(current, user.password_hash)) return res.status(400).json({ error: 'Current password is incorrect' });
  if (pin && !/^\d{6,8}$/.test(pin)) return res.status(400).json({ error: 'PIN must be 6 to 8 digits' });
  await db.prepare('UPDATE users SET kiosk_pin_hash=? WHERE id=?').run(pin ? bcrypt.hashSync(pin, 10) : null, user.id);
  await audit(user.id, pin ? 'set_kiosk_pin' : 'remove_kiosk_pin', 'user', user.id);
  res.json({ ok: true, enabled: !!pin });
});

function offlineLoginPolicyResponse(policy) {
  return {
    enabled: Boolean(policy.enabled),
    max_age_days: Number(policy.max_age_days),
    allowed_roles: OFFLINE_PIN_ROLES,
  };
}

r.get('/auth/offline-policy', auth, async (req, res) => {
  if (req.user.role !== 'owner') return res.status(403).json({ error: 'Only the owner can view offline PIN policy' });
  const policy = await db.prepare('SELECT enabled,max_age_days FROM offline_login_policy WHERE id=1').get();
  if (!policy) return res.status(503).json({ error: 'Offline PIN policy is not initialized' });
  res.json(offlineLoginPolicyResponse(policy));
});

r.put('/auth/offline-policy', auth, async (req, res) => {
  if (req.user.role !== 'owner') return res.status(403).json({ error: 'Only the owner can change offline PIN policy' });
  const { enabled, max_age_days: maxAgeDays } = req.body || {};
  if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be true or false' });
  if (!Number.isInteger(maxAgeDays) || maxAgeDays < 1 || maxAgeDays > 7) {
    return res.status(400).json({ error: 'max_age_days must be an integer from 1 to 7' });
  }
  const updatedAt = now();
  const enabledValue = dialect === 'postgres' ? enabled : Number(enabled);
  await db.transaction(async () => {
    await db.prepare(`UPDATE offline_login_policy
      SET enabled=?,max_age_days=?,updated_by=?,updated_at=? WHERE id=1`)
      .run(enabledValue, maxAgeDays, req.user.id, updatedAt);
    await audit(req.user.id, 'update', 'offline_login_policy', 1, {
      enabled,
      max_age_days: maxAgeDays,
      allowed_roles: OFFLINE_PIN_ROLES,
    });
  })();
  const policy = await db.prepare('SELECT enabled,max_age_days FROM offline_login_policy WHERE id=1').get();
  if (!policy) return res.status(503).json({ error: 'Offline PIN policy is not initialized' });
  res.json(offlineLoginPolicyResponse(policy));
});

async function verifyOfflineDeviceManagerPassword(req, password) {
  const owner = await db.prepare('SELECT password_hash FROM users WHERE id=? AND active=1').get(req.user.id);
  return Boolean(owner && bcrypt.compareSync(String(password || ''), owner.password_hash));
}

r.get('/auth/offline-devices', auth, async (req, res) => {
  if (!['owner', 'auditor'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Only the owner or auditor can view offline device status' });
  }
  const devices = await db.prepare(`SELECT d.id,d.user_id,u.username,u.full_name,d.name,
    d.created_at,d.last_seen_at,d.revoked_at
    FROM offline_login_devices d JOIN users u ON u.id=d.user_id
    ORDER BY d.created_at DESC,d.id`).all();
  if (req.user.role === 'auditor') {
    return res.json({ devices: devices.map(({ created_at, last_seen_at, revoked_at }) => ({
      created_at, last_seen_at, revoked_at,
    })) });
  }
  res.json({ devices });
});

r.post('/auth/offline-devices', auth, async (req, res) => {
  if (req.user.role !== 'owner') return res.status(403).json({ error: 'Only the owner can enroll offline devices' });
  if (!await verifyOfflineDeviceManagerPassword(req, req.body?.current_password)) {
    return res.status(400).json({ error: 'Current password is incorrect' });
  }
  const name = String(req.body?.name || '').trim();
  const userId = Number(req.body?.user_id);
  if (!Number.isSafeInteger(userId) || userId < 1 || !name || name.length > 80) {
    return res.status(400).json({ error: 'A valid user and device name (1–80 characters) are required' });
  }
  const policy = await db.prepare('SELECT enabled FROM offline_login_policy WHERE id=1').get();
  if (!policy) return res.status(503).json({ error: 'Offline PIN policy is not initialized' });
  if (!Boolean(policy.enabled)) {
    return res.status(409).json({ error: 'Offline PIN policy is disabled; enable it before enrolling a device', code: 'offline_pin_disabled' });
  }
  const user = await db.prepare('SELECT id,username,full_name,role FROM users WHERE id=? AND active=1').get(userId);
  if (!user || !OFFLINE_PIN_ROLES.includes(user.role)) {
    return res.status(400).json({ error: 'The selected user is not eligible for offline PIN enrollment', code: 'offline_pin_role_ineligible' });
  }
  const existing = await db.prepare('SELECT id FROM offline_login_devices WHERE user_id=? AND revoked_at IS NULL').get(userId);
  if (existing) return res.status(409).json({ error: 'This user already has an active device; replace it instead', code: 'offline_device_exists' });

  const id = crypto.randomUUID();
  const createdAt = now();
  await db.transaction(async () => {
    await db.prepare(`INSERT INTO offline_login_devices (id,user_id,name,created_at)
      VALUES (?,?,?,?)`).run(id, userId, name, createdAt);
    await db.prepare(`UPDATE auth_sessions SET device_id=?
      WHERE user_id=? AND device_id IS NULL AND revoked_at IS NULL`).run(id, userId);
    await audit(req.user.id, 'enroll', 'offline_login_device', user.id, {
      device_id: id, username: user.username, name,
    });
  })();
  res.status(201).json({
    device: { id, user_id: user.id, username: user.username, full_name: user.full_name, name, created_at: createdAt, last_seen_at: null, revoked_at: null },
  });
});

r.post('/auth/offline-devices/:id/replace', auth, async (req, res) => {
  if (req.user.role !== 'owner') return res.status(403).json({ error: 'Only the owner can replace offline devices' });
  if (!await verifyOfflineDeviceManagerPassword(req, req.body?.current_password)) {
    return res.status(400).json({ error: 'Current password is incorrect' });
  }
  const name = String(req.body?.name || '').trim();
  if (!name || name.length > 80) return res.status(400).json({ error: 'Device name must be 1–80 characters' });
  const policy = await db.prepare('SELECT enabled FROM offline_login_policy WHERE id=1').get();
  if (!policy) return res.status(503).json({ error: 'Offline PIN policy is not initialized' });
  if (!Boolean(policy.enabled)) {
    return res.status(409).json({ error: 'Offline PIN policy is disabled; enable it before replacing a device', code: 'offline_pin_disabled' });
  }
  const previous = await db.prepare(`SELECT d.id,d.user_id,u.username,u.full_name,u.role
    FROM offline_login_devices d JOIN users u ON u.id=d.user_id
    WHERE d.id=? AND d.revoked_at IS NULL AND u.active=1`).get(req.params.id);
  if (!previous) return res.status(404).json({ error: 'Active offline device not found' });
  if (!OFFLINE_PIN_ROLES.includes(previous.role)) {
    return res.status(409).json({ error: 'The device owner is no longer eligible for offline PIN enrollment', code: 'offline_pin_role_ineligible' });
  }
  const id = crypto.randomUUID();
  const replacedAt = now();
  await db.transaction(async () => {
    await db.prepare('UPDATE offline_login_devices SET revoked_at=? WHERE id=? AND revoked_at IS NULL')
      .run(replacedAt, previous.id);
    await db.prepare('UPDATE auth_sessions SET revoked_at=? WHERE device_id=? AND revoked_at IS NULL')
      .run(replacedAt, previous.id);
    await db.prepare(`INSERT INTO offline_login_devices (id,user_id,name,created_at)
      VALUES (?,?,?,?)`).run(id, previous.user_id, name, replacedAt);
    await db.prepare(`UPDATE auth_sessions SET device_id=?
      WHERE user_id=? AND device_id IS NULL AND revoked_at IS NULL`).run(id, previous.user_id);
    await audit(req.user.id, 'replace', 'offline_login_device', previous.user_id, {
      device_id: id, username: previous.username, replaced_device_id: previous.id, name,
    });
  })();
  res.status(201).json({
    device: { id, user_id: previous.user_id, username: previous.username, full_name: previous.full_name, name, created_at: replacedAt, last_seen_at: null, revoked_at: null },
  });
});

r.post('/auth/offline-devices/:id/revoke', auth, async (req, res) => {
  if (req.user.role !== 'owner') return res.status(403).json({ error: 'Only the owner can revoke offline devices' });
  if (!await verifyOfflineDeviceManagerPassword(req, req.body?.current_password)) {
    return res.status(400).json({ error: 'Current password is incorrect' });
  }
  const device = await db.prepare('SELECT id,user_id,name FROM offline_login_devices WHERE id=? AND revoked_at IS NULL').get(req.params.id);
  if (!device) return res.status(404).json({ error: 'Active offline device not found' });
  const revokedAt = now();
  await db.transaction(async () => {
    await db.prepare('UPDATE offline_login_devices SET revoked_at=? WHERE id=? AND revoked_at IS NULL')
      .run(revokedAt, device.id);
    await db.prepare('UPDATE auth_sessions SET revoked_at=? WHERE device_id=? AND revoked_at IS NULL')
      .run(revokedAt, device.id);
    await audit(req.user.id, 'revoke', 'offline_login_device', device.user_id, {
      device_id: device.id, name: device.name,
    });
  })();
  res.json({ ok: true, revoked_at: revokedAt });
});

const publicUser = (u) => ({ id: u.id, username: u.username, full_name: u.full_name, role: u.role, department_id: u.department_id, trade_id: u.trade_id, phone: u.phone, must_change_password: Boolean(u.must_change_password), kiosk_pin_enabled: Boolean(u.kiosk_pin_hash) });

r.post('/auth/refresh', async (req, res) => {
  const session = await rotateRefreshToken(readRefreshCookie(req));
  if (!session) {
    clearRefreshCookie(res);
    return res.status(401).json({ error: 'Session expired. Please sign in again.' });
  }
  setRefreshCookie(res, session.refreshToken, session.maxAgeMs);
  res.json({ token: session.token });
});

r.post('/auth/logout', async (req, res) => {
  await revokeRefreshToken(readRefreshCookie(req));
  clearRefreshCookie(res);
  res.json({ ok: true });
});

r.post('/auth/change-password', auth, async (req, res) => {
  const b = req.body || {};
  const current = String(b.current_password || '');
  const next = String(b.new_password || '');
  if (current.length > 128) return res.status(400).json({ error: 'Current password is too long' });
  const user = await db.prepare('SELECT * FROM users WHERE id=? AND active=1').get(req.user.id);
  if (!user || !bcrypt.compareSync(current, user.password_hash)) return res.status(400).json({ error: 'Current password is incorrect' });
  if (next.length < 12 || next.length > 128) return res.status(400).json({ error: 'New password must be 12 to 128 characters' });
  if (bcrypt.compareSync(next, user.password_hash)) return res.status(400).json({ error: 'Choose a different password' });

  let updated; let session;
  await db.transaction(async () => {
    await db.prepare('UPDATE users SET password_hash=?, must_change_password=0 WHERE id=?').run(bcrypt.hashSync(next, 10), user.id);
    await revokeUserSessions(user.id);
    await audit(user.id, 'change_password', 'user', user.id);
    updated = await db.prepare('SELECT * FROM users WHERE id=?').get(user.id);
    session = await newSession(updated);
  })();
  setRefreshCookie(res, session.refreshToken);
  res.once('finish', () => setTimeout(() => disconnectUser(user.id), 100));
  res.json({ token: session.token, user: publicUser(updated) });
});

r.get('/me', auth, async (req, res) => {
  const u = await db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
  res.json(publicUser(u));
});

r.get('/departments', auth, async (req, res) => {
  const rows = await db.prepare('SELECT * FROM departments WHERE active=1 ORDER BY id').all();
  const visible = seesAllDepts(req.user) ? rows : rows.filter((d) => d.id === req.user.department_id);
  res.json(visible.map((department) => ({
    ...department,
    modules: moduleSettingsForDepartment(department),
  })));
});

r.get('/departments/inactive', auth, async (req, res) => {
  if (req.user.role !== 'owner') return res.status(403).json({ error: 'Only the owner can view inactive departments' });
  const rows = await db.prepare('SELECT * FROM departments WHERE active=0 ORDER BY id').all();
  res.json(rows.map((department) => ({
    ...department,
    modules: moduleSettingsForDepartment(department),
  })));
});

// Let the provisioned owner create the first real department without demo seeding.
r.post('/departments', auth, async (req, res) => {
  if (req.user.role !== 'owner') return res.status(403).json({ error: 'Only the owner can create a department' });
  const body = req.body || {};
  const code = String(body.code || '').trim().toUpperCase();
  const name = String(body.name || '').trim();
  const nameUr = String(body.name_ur || '').trim();
  const icon = String(body.icon || '').trim();
  if (!/^[A-Z0-9]{2,8}$/.test(code) || name.length < 2 || name.length > 60 || nameUr.length > 120 || icon.length > 16) {
    return res.status(400).json({ error: 'Use a department name of 2–60 characters and a code of 2–8 letters/numbers' });
  }
  try {
    const duplicate = await findDepartmentConflict(code, name);
    if (duplicate) return res.status(409).json(departmentConflictResponse(duplicate));
    let department;
    await db.transaction(async () => {
      const created = await db.prepare('INSERT INTO departments (code,name,name_ur,icon,active) VALUES (?,?,?,?,1)')
        .run(code, name, nameUr || null, icon || null);
      await db.prepare('INSERT INTO channels (department_id,name) VALUES (?,?)').run(created.lastInsertRowid, `${code.toLowerCase()}-board`);
      department = await db.prepare('SELECT * FROM departments WHERE id=?').get(created.lastInsertRowid);
      await audit(req.user.id, 'create', 'department', created.lastInsertRowid, { code, name });
    })();
    return res.status(201).json({
      ...department,
      modules: moduleSettingsForDepartment(department),
    });
  } catch (error) {
    const duplicate = error.code === '23505' || String(error.code || '').startsWith('SQLITE_CONSTRAINT');
    if (!duplicate) return res.status(500).json({ error: 'Could not create department' });
    const conflict = await findDepartmentConflict(code, name);
    return res.status(409).json(conflict ? departmentConflictResponse(conflict) : { error: departmentConflictError });
  }
});

r.put('/departments/:id/active', auth, async (req, res) => {
  if (req.user.role !== 'owner') return res.status(403).json({ error: 'Only the owner can change department status' });
  const id = Number(req.params.id);
  const active = req.body && req.body.active;
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'A valid department id is required' });
  if (typeof active !== 'boolean') return res.status(400).json({ error: 'active must be true or false' });

  let outcome;
  await db.transaction(async () => {
    const lock = dialect === 'postgres' ? ' FOR UPDATE' : '';
    const department = await db.prepare(`SELECT * FROM departments WHERE id=?${lock}`).get(id);
    if (!department) {
      outcome = { status: 404, body: { error: 'Department not found' } };
      return;
    }
    if (Number(department.active) === Number(active)) {
      outcome = { status: 200, department };
      return;
    }
    if (!active) {
      const confirmation = String(req.body.confirmation || '').trim().toLocaleLowerCase();
      if (![department.code, department.name].some((value) => String(value || '').trim().toLocaleLowerCase() === confirmation)) {
        outcome = {
          status: 400,
          body: { error: 'Type the department code or name to confirm deactivation', code: 'department_confirmation_mismatch' },
        };
        return;
      }
      if (String(department.code).trim().toUpperCase() === 'ADM'
        || String(department.name).trim().toLocaleLowerCase() === 'admin') {
        outcome = {
          status: 409,
          body: { error: 'The Admin department cannot be deactivated', code: 'admin_department_protected' },
        };
        return;
      }
      const openTasks = Number((await db.prepare(`SELECT COUNT(*) AS count FROM tasks
        WHERE department_id=? AND status<>'done'`).get(id)).count);
      const openFaultTickets = Number((await db.prepare(`SELECT COUNT(*) AS count FROM tech_tickets
        WHERE department_id=? AND status<>'closed'`).get(id)).count);
      const activeEmployees = Number((await db.prepare(`SELECT COUNT(*) AS count FROM users
        WHERE department_id=? AND active=1`).get(id)).count);
      const blockers = { open_tasks: openTasks, open_fault_tickets: openFaultTickets, active_employees: activeEmployees };
      if (openTasks || openFaultTickets || activeEmployees) {
        outcome = {
          status: 409,
          body: { error: 'Resolve department activity before deactivation', code: 'department_has_blockers', blockers },
        };
        return;
      }
    }
    await db.prepare('UPDATE departments SET active=? WHERE id=?').run(active ? 1 : 0, id);
    await audit(req.user.id, active ? 'reactivate' : 'deactivate', 'department', id, {
      code: department.code,
      name: department.name,
    });
    outcome = { status: 200, department: { ...department, active: active ? 1 : 0 } };
  })();

  if (outcome.body) return res.status(outcome.status).json(outcome.body);
  return res.status(outcome.status).json({
    ...outcome.department,
    modules: moduleSettingsForDepartment(outcome.department),
  });
});

r.put('/departments/:id/modules', auth, async (req, res) => {
  if (req.user.role !== 'owner') return res.status(403).json({ error: 'Only the owner can change department modules' });
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'A valid department id is required' });
  const department = await db.prepare('SELECT id, code, active, modules FROM departments WHERE id=?').get(id);
  if (!department || Number(department.active) !== 1) return res.status(404).json({ error: 'Active department not found' });
  const incoming = req.body && req.body.modules;
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming) || !Object.keys(incoming).length) {
    return res.status(400).json({ error: 'Provide at least one department module setting' });
  }
  for (const [key, enabled] of Object.entries(incoming)) {
    if (!MODULE_KEYS.has(key)) return res.status(400).json({ error: `Unknown department module: ${key}` });
    if (typeof enabled !== 'boolean') return res.status(400).json({ error: `Module "${key}" must be true or false` });
    if (enabled && !moduleSupportsDepartment(department, key)) {
      return res.status(400).json({ error: `Module "${key}" is not supported by this department` });
    }
  }
  const modules = { ...moduleSettingsForDepartment(department), ...incoming };
  await db.transaction(async () => {
    await db.prepare('UPDATE departments SET modules=? WHERE id=?').run(JSON.stringify(modules), id);
    await audit(req.user.id, 'update', 'department_modules', id, { modules });
  })();
  res.json({ ...department, modules });
});

// Everything the UI needs to build menus and forms for one department in a single call.
r.get('/departments/:id/config', auth, async (req, res) => {
  const id = Number(req.params.id);
  if (!canAccessDept(req.user, id)) return res.status(403).json({ error: 'No access to this department' });
  const { loadDefs, fieldCanView } = require('../custom');
  let recordTypes = await db.prepare('SELECT * FROM record_types WHERE department_id=? AND active=1 ORDER BY id').all(id);
  if (!await departmentHasModule(id, 'camera_wall')) {
    recordTypes = recordTypes.filter((recordType) => recordType.code !== 'camera');
  }
  const recordTypesWithFields = await Promise.all(recordTypes.map(async (rt) => ({
    ...rt, fields: (await loadDefs({ recordTypeId: rt.id })).filter((field) => fieldCanView(req.user, field)),
  })));
  res.json({
    trades: await db.prepare('SELECT * FROM trades WHERE department_id=? AND active=1 ORDER BY name').all(id),
    taskFields: (await loadDefs({ deptId: id, scope: 'task' })).filter((field) => fieldCanView(req.user, field)),
    employeeFields: (await loadDefs({ deptId: id, scope: 'employee' })).filter((field) => fieldCanView(req.user, field)),
    recordTypes: recordTypesWithFields,
  });
});

r.get('/users', auth, async (req, res) => {
  const dept = req.query.dept ? Number(req.query.dept) : null;
  let sql = `SELECT u.id, u.username, u.full_name, u.role, u.department_id, u.trade_id, u.supervisor_id, u.phone, t.name AS trade
             FROM users u LEFT JOIN trades t ON t.id=u.trade_id WHERE u.active=1`;
  const args = [];
  if (!seesAllDepts(req.user)) { sql += ' AND u.department_id=?'; args.push(req.user.department_id); }
  else if (dept) { sql += ' AND u.department_id=?'; args.push(dept); }
  const rows = await db.prepare(sql + ' ORDER BY u.full_name').all(...args);
  res.json(await Promise.all(rows.map(async (u) => ({
    ...u,
    online: isOnline(u.id),
    trades: await db.prepare(`SELECT t.id,t.name,et.level,et.primary_flag
      FROM employee_trades et JOIN trades t ON t.id=et.trade_id WHERE et.user_id=? AND t.active=1 ORDER BY et.primary_flag DESC,t.name`).all(u.id),
  }))));
});

r.put('/users/:id/supervisor', auth, async (req, res) => {
  const target = await db.prepare('SELECT id,department_id,role,active FROM users WHERE id=? AND active=1').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'Employee not found' });
  if (!canConfigureDept(req.user, target.department_id)) return res.status(403).json({ error: 'Only a department configurator can assign a supervisor' });
  const rawSupervisorId = (req.body || {}).supervisor_id;
  const supervisorId = rawSupervisorId === null || rawSupervisorId === '' || rawSupervisorId === undefined
    ? null : Number(rawSupervisorId);
  if (supervisorId !== null && (!Number.isSafeInteger(supervisorId) || supervisorId < 1)) {
    return res.status(400).json({ error: 'supervisor_id must identify an active supervisor in this department or be null' });
  }
  if (supervisorId === target.id) return res.status(400).json({ error: 'An employee cannot supervise themself' });
  if (supervisorId !== null) {
    const supervisor = await db.prepare(`SELECT id FROM users
      WHERE id=? AND department_id=? AND role='supervisor' AND active=1`).get(supervisorId, target.department_id);
    if (!supervisor) return res.status(400).json({ error: 'Supervisor must be active in the same department' });
  }
  await db.transaction(async () => {
    await db.prepare('UPDATE users SET supervisor_id=? WHERE id=?').run(supervisorId, target.id);
    await audit(req.user.id, 'assign_supervisor', 'user', target.id, { supervisor_id: supervisorId });
  })();
  res.json({ id: target.id, supervisor_id: supervisorId });
});

r.post('/users', auth, async (req, res) => {
  const b = req.body || {};
  const username = String(b.username || '').trim().toLowerCase();
  const fullName = String(b.full_name || '').trim();
  const password = String(b.password || '');
  const phone = String(b.phone || '').trim();
  const deptId = Number(b.department_id);
  if (!canConfigureDept(req.user, deptId) && !(req.user.role === 'supervisor' && req.user.department_id === deptId))
    return res.status(403).json({ error: 'Not allowed' });
  if (Number.isSafeInteger(deptId) && deptId > 0
    && !await db.prepare('SELECT id FROM departments WHERE id=? AND active=1').get(deptId)) {
    return res.status(400).json({ error: 'Department is not active' });
  }
  if (!username || !password || !fullName) return res.status(400).json({ error: 'username, password, full_name required' });
  if (username.length > 80 || fullName.length > 120 || password.length > 128 || phone.length > 40)
    return res.status(400).json({ error: 'A user field exceeds its maximum length' });
  if (password.length < 12) return res.status(400).json({ error: 'Password must be at least 12 characters' });
  const role = ROLES.includes(b.role) ? b.role : 'staff';
  if (['owner', 'auditor', 'itadmin'].includes(role) && req.user.role !== 'owner')
    return res.status(403).json({ error: 'Only an owner can create privileged accounts' });
  const tradeId = b.trade_id ? Number(b.trade_id) : null;
  if (b.trade_id && (!Number.isSafeInteger(tradeId)
    || !await db.prepare('SELECT id FROM trades WHERE id=? AND department_id=? AND active=1').get(tradeId, deptId))) {
    return res.status(400).json({ error: 'Trade must be active in the employee department' });
  }
  try {
    let info;
    await db.transaction(async () => {
      info = await db.prepare('INSERT INTO users (username,password_hash,full_name,role,department_id,trade_id,phone,must_change_password,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(username, bcrypt.hashSync(password, 10), fullName, role, deptId || null, tradeId, phone || null, 1, now());
      if (tradeId) await db.prepare(`INSERT INTO employee_trades (user_id,trade_id,level,primary_flag,created_at)
        VALUES (?,?,?,1,?)`).run(info.lastInsertRowid, tradeId, 'skilled', now());
      await audit(req.user.id, 'create', 'user', info.lastInsertRowid, { username, role });
    })();
    res.status(201).json({ id: info.lastInsertRowid });
  } catch (e) {
    res.status(400).json({ error: String(e.message).includes('UNIQUE') ? 'Username already exists' : e.message });
  }
});

r.post('/users/:id/password-reset', auth, async (req, res) => {
  const target = await db.prepare('SELECT id, username, department_id FROM users WHERE id=? AND active=1').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (!canManageDept(req.user, target.department_id)) return res.status(403).json({ error: 'Not allowed to reset this user password' });
  const temporaryPassword = String((req.body || {}).temporary_password || '');
  if (temporaryPassword.length < 12 || temporaryPassword.length > 128) return res.status(400).json({ error: 'Temporary password must be 12 to 128 characters' });

  await db.transaction(async () => {
    await db.prepare('UPDATE users SET password_hash=?, must_change_password=1 WHERE id=?')
      .run(bcrypt.hashSync(temporaryPassword, 10), target.id);
    await revokeUserSessions(target.id);
    await audit(req.user.id, 'reset_password', 'user', target.id, { username: target.username });
  })();
  res.once('finish', () => setTimeout(() => disconnectUser(target.id), 100));
  res.json({ ok: true, must_change_password: true });
});

// ---- Trades (department defines its own tradesman / skill types) ----
r.get('/trades', auth, async (req, res) => {
  const dept = Number(req.query.dept || req.user.department_id);
  if (!canAccessDept(req.user, dept)) return res.status(403).json({ error: 'No access' });
  res.json(await db.prepare('SELECT * FROM trades WHERE department_id=? AND active=1 ORDER BY name').all(dept));
});
r.post('/trades', auth, async (req, res) => {
  const dept = Number(req.body.department_id || req.user.department_id);
  if (!canConfigureDept(req.user, dept)) return res.status(403).json({ error: 'Only the department head or owner can add trades' });
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'name required' });
  try {
    const info = await db.prepare('INSERT INTO trades (department_id, name) VALUES (?,?)').run(dept, name);
    await audit(req.user.id, 'create', 'trade', info.lastInsertRowid, { name, dept });
    res.status(201).json({ id: info.lastInsertRowid, name });
  } catch { res.status(400).json({ error: 'Trade already exists' }); }
});
r.delete('/trades/:id', auth, async (req, res) => {
  const t = await db.prepare('SELECT * FROM trades WHERE id=?').get(req.params.id);
  if (!t) return res.status(404).json({ error: 'Not found' });
  if (!canConfigureDept(req.user, t.department_id)) return res.status(403).json({ error: 'Not allowed' });
  await db.prepare('UPDATE trades SET active=0 WHERE id=?').run(t.id);
  await audit(req.user.id, 'delete', 'trade', t.id);
  res.json({ ok: true });
});

module.exports = r;
