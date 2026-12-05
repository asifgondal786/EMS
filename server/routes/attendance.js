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
  const canViewTeam = canManageDept(req.user, deptId) || req.user.role === 'auditor';
  const rows = await db.prepare(`SELECT u.id AS user_id, u.full_name, u.role, a.id, a.attendance_date,
      a.clock_in_at, a.clock_in_note, a.clock_out_at, a.clock_out_note,
      ci.full_name AS clock_in_by_name, co.full_name AS clock_out_by_name
    FROM users u LEFT JOIN attendance a ON a.user_id=u.id AND a.attendance_date=?
    LEFT JOIN users ci ON ci.id=a.clock_in_by LEFT JOIN users co ON co.id=a.clock_out_by
    WHERE u.department_id=? AND u.active=1 ${canViewTeam ? '' : 'AND u.id=?'} ORDER BY u.full_name`)
    .all(...(canViewTeam ? [date, deptId] : [date, deptId, req.user.id]));
  res.json({ date, department_id: deptId, rows });
});

async function recordAction(targetUserId, actor, action, note) {
  if (!['in', 'out'].includes(action)) throw httpErr(400, 'Action must be in or out');
  if (note.length > 500) throw httpErr(400, 'Note must be 500 characters or fewer');
  const target = await db.prepare('SELECT id, department_id, full_name FROM users WHERE id=? AND active=1').get(targetUserId);
  if (!target || !target.department_id) throw httpErr(404, 'Active department employee not found');
  if (target.id !== actor.id && !canManageDept(actor, target.department_id)) throw httpErr(403, 'Only a supervisor, head or owner can record attendance for another employee');
  if (target.id !== actor.id && !note) throw httpErr(400, 'A note is required when recording attendance for another employee');

  const date = todayLocal(); const at = now(); let row;
  await db.transaction(async () => {
    if (action === 'in') {
      const inserted = await db.prepare(`INSERT INTO attendance
        (user_id,department_id,attendance_date,clock_in_at,clock_in_by,clock_in_note,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(user_id,attendance_date) DO NOTHING`)
        .run(target.id, target.department_id, date, at, actor.id, note || null, at, at);
      if (!inserted.changes) throw httpErr(409, 'Attendance is already recorded for today');
      row = await db.prepare('SELECT * FROM attendance WHERE user_id=? AND attendance_date=?').get(target.id, date);
      await audit(actor.id, target.id === actor.id ? 'clock_in' : 'attendance_clock_in', 'attendance', row.id,
        { employee_id: target.id, attendance_date: date, note: note || null });
    } else {
      const current = await db.prepare('SELECT * FROM attendance WHERE user_id=? AND attendance_date=?').get(target.id, date);
      if (!current || !current.clock_in_at) throw httpErr(409, 'Clock in before clocking out');
      if (current.clock_out_at) throw httpErr(409, 'Attendance is already closed for today');
      const updated = await db.prepare(`UPDATE attendance SET clock_out_at=?,clock_out_by=?,clock_out_note=?,updated_at=?
        WHERE id=? AND clock_out_at IS NULL`).run(at, actor.id, note || null, at, current.id);
      if (updated.changes !== 1) throw httpErr(409, 'Attendance was updated by another request');
      row = await db.prepare('SELECT * FROM attendance WHERE id=?').get(current.id);
      await audit(actor.id, target.id === actor.id ? 'clock_out' : 'attendance_clock_out', 'attendance', row.id,
        { employee_id: target.id, attendance_date: date, note: note || null });
    }
  })();
  emitDept(target.department_id, 'attendance:update', { user_id: target.id, attendance_date: date });
  return { ...row, user_id: target.id, full_name: target.full_name };
}

r.post('/attendance/clock', auth, async (req, res) => {
  try {
    if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
    const row = await recordAction(req.user.id, req.user, String(req.body?.action || ''), String(req.body?.note || '').trim());
    return res.status(req.body.action === 'in' ? 201 : 200).json(row);
  } catch (error) { return res.status(error.status || 500).json({ error: error.status ? error.message : 'Could not record attendance' }); }
});

r.post('/attendance/mark', auth, async (req, res) => {
  try {
    const targetId = Number(req.body?.user_id);
    if (!Number.isInteger(targetId) || targetId < 1) return res.status(400).json({ error: 'Employee is required' });
    const target = await db.prepare('SELECT department_id FROM users WHERE id=? AND active=1').get(targetId);
    if (!target) return res.status(404).json({ error: 'Active employee not found' });
    if (!canManageDept(req.user, target.department_id)) return res.status(403).json({ error: 'Only a supervisor, head or owner can mark attendance' });
    const row = await recordAction(targetId, req.user, String(req.body?.action || ''), String(req.body?.note || '').trim());
    return res.status(req.body.action === 'in' ? 201 : 200).json(row);
  } catch (error) { return res.status(error.status || 500).json({ error: error.status ? error.message : 'Could not record attendance' }); }
});

module.exports = r;
