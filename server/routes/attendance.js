const asyncRouter = require('../async-router');
const { db, now, audit } = require('../db');
const { auth, canAccessDept, canManageDept } = require('../auth');
const { emitDept } = require('../realtime');
const { todayLocal } = require('../time');

const r = asyncRouter();
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const validDate = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
};

r.get('/attendance', auth, async (req, res) => {
  const deptId = Number(req.query.dept || req.user.department_id);
  const date = String(req.query.date || todayLocal());
  if (!Number.isInteger(deptId) || deptId < 1 || !canAccessDept(req.user, deptId)) return res.status(403).json({ error: 'No access to this department' });
  if (!validDate(date)) return res.status(400).json({ error: 'Date must be a valid YYYY-MM-DD date' });
  const dept = await db.prepare('SELECT id, code FROM departments WHERE id=? AND active=1').get(deptId);
  if (!dept) return res.status(404).json({ error: 'Active department not found' });
  const canViewTeam = canManageDept(req.user, deptId) || req.user.role === 'auditor';
  const rows = await db.prepare(`SELECT u.id AS user_id, u.full_name, u.role, a.id, a.attendance_date,
      a.clock_in_at, a.clock_in_note, a.clock_in_method, a.clock_in_qr, a.clock_in_lat, a.clock_in_lng,
      a.clock_in_source, a.clock_out_at, a.clock_out_note, a.clock_out_method, a.clock_out_qr, a.clock_out_lat, a.clock_out_lng,
      a.clock_out_source,
      ci.full_name AS clock_in_by_name, co.full_name AS clock_out_by_name
    FROM users u LEFT JOIN attendance a ON a.user_id=u.id AND a.attendance_date=?
    LEFT JOIN users ci ON ci.id=a.clock_in_by LEFT JOIN users co ON co.id=a.clock_out_by
    WHERE u.department_id=? AND u.active=1 ${canViewTeam ? '' : 'AND u.id=?'} ORDER BY u.full_name`)
    .all(...(canViewTeam ? [date, deptId] : [date, deptId, req.user.id]));
  res.json({ date, department_id: deptId, attendance_qr: `EMS-ATTEND:${dept.code}`, rows });
});

function parseCapture(targetDeptCode, actorId, targetId, raw = {}) {
  const isSupervisorMark = targetId !== actorId;
  let method = String(raw.method || '').trim().toLowerCase();
  const qr = String(raw.qr_code || '').trim();
  const hasLat = raw.lat !== undefined && raw.lat !== null && raw.lat !== '';
  const hasLng = raw.lng !== undefined && raw.lng !== null && raw.lng !== '';
  if (hasLat !== hasLng) throw httpErr(400, 'Both latitude and longitude are required for GPS capture');
  let lat = null; let lng = null;
  if (hasLat) {
    lat = Number(raw.lat); lng = Number(raw.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      throw httpErr(400, 'GPS coordinates are out of range');
    }
    lat = Math.round(lat * 1e6) / 1e6;
    lng = Math.round(lng * 1e6) / 1e6;
  }
  if (!method) method = isSupervisorMark ? 'supervisor' : qr ? 'qr' : hasLat ? 'gps' : 'manual';
  if (!['manual', 'qr', 'gps', 'supervisor'].includes(method)) throw httpErr(400, 'Unsupported attendance capture method');
  if (isSupervisorMark && method !== 'supervisor') throw httpErr(400, 'Supervisor attendance entries must use supervisor method');
  let normalizedQr = null;
  if (method === 'qr' || qr) {
    if (qr.length > 120) throw httpErr(400, 'Attendance QR code is too long');
    const match = qr.match(/^EMS-ATTEND:([A-Z0-9_-]{2,12})(?::(.{1,60}))?$/i);
    if (!match || match[1].toUpperCase() !== String(targetDeptCode || '').toUpperCase()) {
      throw httpErr(400, `Scan a valid EMS-ATTEND:${targetDeptCode} QR code`);
    }
    normalizedQr = match[2] ? `EMS-ATTEND:${match[1].toUpperCase()}:${match[2].trim()}` : `EMS-ATTEND:${match[1].toUpperCase()}`;
  }
  if (method === 'gps' && lat === null) throw httpErr(400, 'GPS coordinates are required for GPS attendance');
  return { method, qr: normalizedQr, lat, lng };
}

async function recordAction(targetUserId, actor, action, note, captureInput = {}) {
  if (!['in', 'out'].includes(action)) throw httpErr(400, 'Action must be in or out');
  if (note.length > 500) throw httpErr(400, 'Note must be 500 characters or fewer');
  const target = await db.prepare(`SELECT u.id, u.department_id, u.full_name, d.code AS department_code
    FROM users u JOIN departments d ON d.id=u.department_id WHERE u.id=? AND u.active=1 AND d.active=1`).get(targetUserId);
  if (!target || !target.department_id) throw httpErr(404, 'Active department employee not found');
  if (target.id !== actor.id && !canManageDept(actor, target.department_id)) throw httpErr(403, 'Only a supervisor, head or owner can record attendance for another employee');
  if (target.id !== actor.id && !note) throw httpErr(400, 'A note is required when recording attendance for another employee');
  const capture = parseCapture(target.department_code, actor.id, target.id, captureInput);

  const date = todayLocal(); const at = now(); let row;
  await db.transaction(async () => {
    if (action === 'in') {
      const inserted = await db.prepare(`INSERT INTO attendance
        (user_id,department_id,attendance_date,clock_in_at,clock_in_by,clock_in_note,clock_in_method,clock_in_source,clock_in_qr,clock_in_lat,clock_in_lng,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,attendance_date) DO NOTHING`)
        .run(target.id, target.department_id, date, at, actor.id, note || null, capture.method, 'manual', capture.qr, capture.lat, capture.lng, at, at);
      if (!inserted.changes) throw httpErr(409, 'Attendance is already recorded for today');
      row = await db.prepare('SELECT * FROM attendance WHERE user_id=? AND attendance_date=?').get(target.id, date);
      await audit(actor.id, target.id === actor.id ? 'clock_in' : 'attendance_clock_in', 'attendance', row.id,
        { employee_id: target.id, attendance_date: date, method: capture.method, note: note || null });
    } else {
      const current = await db.prepare('SELECT * FROM attendance WHERE user_id=? AND attendance_date=?').get(target.id, date);
      if (!current || !current.clock_in_at) throw httpErr(409, 'Clock in before clocking out');
      if (current.clock_out_at) throw httpErr(409, 'Attendance is already closed for today');
      const updated = await db.prepare(`UPDATE attendance SET clock_out_at=?,clock_out_by=?,clock_out_note=?,clock_out_method=?,clock_out_source='manual',clock_out_qr=?,clock_out_lat=?,clock_out_lng=?,updated_at=?
        WHERE id=? AND clock_out_at IS NULL`).run(at, actor.id, note || null, capture.method, capture.qr, capture.lat, capture.lng, at, current.id);
      if (updated.changes !== 1) throw httpErr(409, 'Attendance was updated by another request');
      row = await db.prepare('SELECT * FROM attendance WHERE id=?').get(current.id);
      await audit(actor.id, target.id === actor.id ? 'clock_out' : 'attendance_clock_out', 'attendance', row.id,
        { employee_id: target.id, attendance_date: date, method: capture.method, note: note || null });
    }
  })();
  emitDept(target.department_id, 'attendance:update', { user_id: target.id, attendance_date: date });
  return { ...row, user_id: target.id, full_name: target.full_name };
}

r.post('/attendance/clock', auth, async (req, res) => {
  try {
    if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
    const body = req.body || {};
    const row = await recordAction(req.user.id, req.user, String(body.action || ''), String(body.note || '').trim(), body);
    return res.status(body.action === 'in' ? 201 : 200).json(row);
  } catch (error) { return res.status(error.status || 500).json({ error: error.status ? error.message : 'Could not record attendance' }); }
});

r.post('/attendance/mark', auth, async (req, res) => {
  try {
    const body = req.body || {};
    const targetId = Number(body.user_id);
    if (!Number.isInteger(targetId) || targetId < 1) return res.status(400).json({ error: 'Employee is required' });
    const target = await db.prepare('SELECT department_id FROM users WHERE id=? AND active=1').get(targetId);
    if (!target) return res.status(404).json({ error: 'Active employee not found' });
    if (!canManageDept(req.user, target.department_id)) return res.status(403).json({ error: 'Only a supervisor, head or owner can mark attendance' });
    const row = await recordAction(targetId, req.user, String(body.action || ''), String(body.note || '').trim(), body);
    return res.status(body.action === 'in' ? 201 : 200).json(row);
  } catch (error) { return res.status(error.status || 500).json({ error: error.status ? error.message : 'Could not record attendance' }); }
});

module.exports = r;
