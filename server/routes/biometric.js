'use strict';

const crypto = require('node:crypto');
const asyncRouter = require('../async-router');
const { db, now, audit } = require('../db');
const { auth } = require('../auth');
const { todayLocal } = require('../time');
const { emitDept } = require('../realtime');
const { getAdapter, adapterName } = require('../biometric-adapter');

const r = asyncRouter();
const ADMIN_ROLES = new Set(['owner', 'itadmin']);
const httpErr = (status, message, code) => Object.assign(new Error(message), { status, code });
const tokenDigest = (token) => crypto.createHash('sha256').update(token).digest('hex');
const isAdmin = (user) => ADMIN_ROLES.has(user.role);

function requireAdmin(req, res) {
  if (!isAdmin(req.user)) {
    res.status(403).json({ error: 'Only the owner or IT administrator can manage biometric devices' });
    return false;
  }
  return true;
}

function publicDevice(device, mappings = []) {
  return {
    id: device.id,
    name: device.name,
    created_at: device.created_at,
    revoked_at: device.revoked_at,
    mappings,
  };
}

r.get('/biometric/devices', auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const devices = await db.prepare('SELECT id,name,created_at,revoked_at FROM biometric_devices ORDER BY id DESC').all();
  const mappings = await db.prepare(`SELECT m.id,m.device_id,m.external_employee_id,m.user_id,u.full_name,
      u.department_id,d.name AS department_name,m.created_at,m.revoked_at
    FROM biometric_employee_mappings m
    JOIN users u ON u.id=m.user_id
    LEFT JOIN departments d ON d.id=u.department_id
    ORDER BY m.id DESC`).all();
  const byDevice = new Map();
  for (const mapping of mappings) {
    const list = byDevice.get(Number(mapping.device_id)) || [];
    list.push(mapping);
    byDevice.set(Number(mapping.device_id), list);
  }
  res.json({
    adapter: adapterName(),
    enabled: Boolean(getAdapter()),
    devices: devices.map((device) => publicDevice(device, byDevice.get(Number(device.id)) || [])),
  });
});

r.get('/biometric/employees', auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const rows = await db.prepare(`SELECT u.id,u.full_name,u.department_id,d.name AS department_name
    FROM users u JOIN departments d ON d.id=u.department_id
    WHERE u.active=1 AND d.active=1 AND u.role IN ('head','supervisor','staff','field')
    ORDER BY d.name,u.full_name`).all();
  res.json(rows);
});

r.post('/biometric/devices', auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const name = String((req.body || {}).name || '').trim();
  if (!name || name.length > 80) return res.status(400).json({ error: 'Device name must contain 1 to 80 characters' });
  const token = crypto.randomBytes(32).toString('base64url');
  const createdAt = now();
  const device = await db.transaction(async () => {
    const result = await db.prepare(`INSERT INTO biometric_devices (name,token_hash,created_by,created_at)
      VALUES (?,?,?,?)`).run(name, tokenDigest(token), req.user.id, createdAt);
    const created = await db.prepare('SELECT id,name,created_at,revoked_at FROM biometric_devices WHERE id=?').get(result.lastInsertRowid);
    await audit(req.user.id, 'create', 'biometric_device', created.id, { name });
    return created;
  })();
  res.status(201).json({ device: publicDevice(device), token });
});

r.post('/biometric/devices/:id/revoke', auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid device ID' });
  const device = await db.prepare('SELECT id,name,revoked_at FROM biometric_devices WHERE id=?').get(id);
  if (!device) return res.status(404).json({ error: 'Device not found' });
  if (!device.revoked_at) {
    const revokedAt = now();
    await db.transaction(async () => {
      await db.prepare('UPDATE biometric_devices SET revoked_at=? WHERE id=? AND revoked_at IS NULL').run(revokedAt, id);
      await audit(req.user.id, 'revoke', 'biometric_device', id, { name: device.name });
    })();
  }
  res.json({ ok: true, id, revoked_at: device.revoked_at || now() });
});

r.post('/biometric/devices/:id/mappings', auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const deviceId = Number(req.params.id);
  const userId = Number((req.body || {}).user_id);
  const externalEmployeeId = String((req.body || {}).external_employee_id || '').trim();
  if (!Number.isSafeInteger(deviceId) || deviceId < 1) return res.status(400).json({ error: 'Invalid device ID' });
  if (!Number.isSafeInteger(userId) || userId < 1) return res.status(400).json({ error: 'Employee is required' });
  if (!externalEmployeeId || externalEmployeeId.length > 120) {
    return res.status(400).json({ error: 'External employee ID must contain 1 to 120 characters' });
  }
  const device = await db.prepare('SELECT id FROM biometric_devices WHERE id=? AND revoked_at IS NULL').get(deviceId);
  if (!device) return res.status(404).json({ error: 'Active device not found' });
  const employee = await db.prepare(`SELECT id FROM users WHERE id=? AND active=1
    AND role IN ('head','supervisor','staff','field')
    AND EXISTS (SELECT 1 FROM departments d WHERE d.id=users.department_id AND d.active=1)`).get(userId);
  if (!employee) return res.status(404).json({ error: 'Active employee not found' });
  const createdAt = now();
  const mapped = await db.transaction(async () => {
    const result = await db.prepare(`INSERT INTO biometric_employee_mappings
      (device_id,external_employee_id,user_id,created_by,created_at)
      VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING`)
      .run(deviceId, externalEmployeeId, userId, req.user.id, createdAt);
    if (!result.changes) return null;
    await audit(req.user.id, 'create', 'biometric_employee_mapping', result.lastInsertRowid, {
      device_id: deviceId, user_id: userId, external_employee_id: externalEmployeeId,
    });
    return db.prepare(`SELECT m.id,m.device_id,m.external_employee_id,m.user_id,u.full_name,
        u.department_id,d.name AS department_name,m.created_at,m.revoked_at
      FROM biometric_employee_mappings m JOIN users u ON u.id=m.user_id
      LEFT JOIN departments d ON d.id=u.department_id WHERE m.id=?`).get(result.lastInsertRowid);
  })();
  if (!mapped) return res.status(409).json({ error: 'This device or employee already has an active mapping' });
  res.status(201).json(mapped);
});

r.post('/biometric/mappings/:id/revoke', auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid mapping ID' });
  const mapping = await db.prepare('SELECT id,device_id,external_employee_id,user_id,revoked_at FROM biometric_employee_mappings WHERE id=?').get(id);
  if (!mapping) return res.status(404).json({ error: 'Mapping not found' });
  if (!mapping.revoked_at) {
    const revokedAt = now();
    await db.transaction(async () => {
      await db.prepare('UPDATE biometric_employee_mappings SET revoked_at=? WHERE id=? AND revoked_at IS NULL').run(revokedAt, id);
      await audit(req.user.id, 'revoke', 'biometric_employee_mapping', id, {
        device_id: mapping.device_id, user_id: mapping.user_id, external_employee_id: mapping.external_employee_id,
      });
    })();
  }
  res.json({ ok: true, id, revoked_at: mapping.revoked_at || now() });
});

function eventToken(req) {
  const match = String(req.get('authorization') || '').match(/^Bearer ([A-Za-z0-9_-]{43})$/);
  return match ? match[1] : '';
}

r.post('/biometric/events', async (req, res) => {
  const adapter = getAdapter();
  if (!adapter) return res.status(503).json({ error: 'Biometric mock adapter is disabled', code: 'biometric_adapter_disabled' });
  const token = eventToken(req);
  if (!token) return res.status(401).json({ error: 'Device authorization is required' });
  const device = await db.prepare(`SELECT id FROM biometric_devices
    WHERE token_hash=? AND revoked_at IS NULL`).get(tokenDigest(token));
  if (!device) return res.status(401).json({ error: 'Device authorization is invalid' });

  let event;
  try { event = adapter.normalizeEvent(req.body); }
  catch (error) { return res.status(error.status || 400).json({ error: error.message }); }

  const payloadHash = crypto.createHash('sha256')
    .update(JSON.stringify([event.raw_id, event.employee_ref, event.action]))
    .digest('hex');
  const date = todayLocal();
  const at = now();
  let responseBody; let departmentId; let status = 200;
  try {
    responseBody = await db.transaction(async () => {
      const prior = await db.prepare(`SELECT payload_hash,response FROM biometric_event_receipts
        WHERE device_id=? AND raw_id=?`).get(device.id, event.raw_id);
      if (prior) {
        if (prior.payload_hash !== payloadHash) throw httpErr(409, 'raw_id was already used for a different event', 'biometric_raw_id_conflict');
        return { ...(JSON.parse(prior.response)), duplicate: true };
      }

      const receipt = await db.prepare(`INSERT INTO biometric_event_receipts
        (device_id,raw_id,payload_hash,created_at) VALUES (?,?,?,?) ON CONFLICT DO NOTHING`)
        .run(device.id, event.raw_id, payloadHash, at);
      if (!receipt.changes) {
        const concurrent = await db.prepare(`SELECT payload_hash,response FROM biometric_event_receipts
          WHERE device_id=? AND raw_id=?`).get(device.id, event.raw_id);
        if (concurrent.payload_hash !== payloadHash) throw httpErr(409, 'raw_id was already used for a different event', 'biometric_raw_id_conflict');
        return { ...(JSON.parse(concurrent.response)), duplicate: true };
      }

      const mapping = await db.prepare(`SELECT m.user_id,u.department_id
        FROM biometric_employee_mappings m JOIN users u ON u.id=m.user_id
        JOIN departments d ON d.id=u.department_id
        WHERE m.device_id=? AND m.external_employee_id=? AND m.revoked_at IS NULL
          AND u.active=1 AND d.active=1`).get(device.id, event.employee_ref);
      if (!mapping) throw httpErr(404, 'No active employee mapping exists for this device', 'biometric_mapping_not_found');
      departmentId = Number(mapping.department_id);
      let row;
      if (event.action === 'in') {
        const inserted = await db.prepare(`INSERT INTO attendance
          (user_id,department_id,attendance_date,clock_in_at,clock_in_by,clock_in_method,clock_in_source,created_at,updated_at)
          VALUES (?,?,?,?,?,'manual','biometric',?,?)
          ON CONFLICT(user_id,attendance_date) DO NOTHING`)
          .run(mapping.user_id, mapping.department_id, date, at, mapping.user_id, at, at);
        if (!inserted.changes) throw httpErr(409, 'Attendance is already recorded for today', 'biometric_attendance_conflict');
        row = await db.prepare('SELECT * FROM attendance WHERE user_id=? AND attendance_date=?').get(mapping.user_id, date);
        status = 201;
      } else {
        const current = await db.prepare('SELECT * FROM attendance WHERE user_id=? AND attendance_date=?').get(mapping.user_id, date);
        if (!current || !current.clock_in_at) throw httpErr(409, 'Clock in before clocking out', 'biometric_attendance_conflict');
        if (current.clock_out_at) throw httpErr(409, 'Attendance is already closed for today', 'biometric_attendance_conflict');
        const updated = await db.prepare(`UPDATE attendance SET clock_out_at=?,clock_out_by=?,clock_out_method='manual',
          clock_out_source='biometric',updated_at=? WHERE id=? AND clock_out_at IS NULL`)
          .run(at, mapping.user_id, at, current.id);
        if (updated.changes !== 1) throw httpErr(409, 'Attendance was updated by another request', 'biometric_attendance_conflict');
        row = await db.prepare('SELECT * FROM attendance WHERE id=?').get(current.id);
      }
      const result = {
        ok: true,
        attendance_id: Number(row.id),
        employee_id: Number(mapping.user_id),
        attendance_date: date,
        action: event.action,
        source: 'biometric',
      };
      await db.prepare(`UPDATE biometric_event_receipts SET attendance_id=?,response=?
        WHERE device_id=? AND raw_id=?`).run(row.id, JSON.stringify(result), device.id, event.raw_id);
      await audit(null, `biometric_clock_${event.action}`, 'attendance', row.id, {
        device_id: device.id, raw_id: event.raw_id, employee_id: mapping.user_id, attendance_date: date,
      });
      return result;
    })();
  } catch (error) {
    if (!error.status) throw error;
    return res.status(error.status).json({
      error: error.message,
      ...(error.code ? { code: error.code } : {}),
    });
  }
  if (departmentId) emitDept(departmentId, 'attendance:update', { user_id: responseBody.employee_id, attendance_date: date });
  if (responseBody.duplicate) return res.json(responseBody);
  return res.status(status).json(responseBody);
});

module.exports = r;
