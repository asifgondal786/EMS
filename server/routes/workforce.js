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
const validTime = (value) => {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  return match ? value : null;
};
const conflict = (error) => error.code === '23505' || String(error.code || '').startsWith('SQLITE_CONSTRAINT');

r.get('/shifts', auth, async (req, res) => {
  const deptId = Number(req.query.dept || req.user.department_id);
  if (!Number.isInteger(deptId) || deptId < 1 || !canAccessDept(req.user, deptId)) return res.status(403).json({ error: 'No access to this department' });
  const rows = await db.prepare('SELECT id, department_id, name, starts_at, ends_at FROM shifts WHERE department_id=? AND active=1 ORDER BY starts_at, name').all(deptId);
  res.json(rows);
});

r.get('/roster', auth, async (req, res) => {
  const deptId = Number(req.query.dept || req.user.department_id);
  const date = String(req.query.date || todayLocal());
  if (!Number.isInteger(deptId) || deptId < 1 || !canAccessDept(req.user, deptId)) return res.status(403).json({ error: 'No access to this department' });
  if (!validDate(date)) return res.status(400).json({ error: 'Date must be a valid YYYY-MM-DD date' });
  const canViewTeam = canManageDept(req.user, deptId) || req.user.role === 'auditor';
  const rows = await db.prepare(`SELECT u.id AS user_id, u.full_name, u.role, r.id, r.shift_date, r.post, r.note,
      s.id AS shift_id, s.name AS shift_name, s.starts_at, s.ends_at, a.full_name AS assigned_by_name
    FROM users u LEFT JOIN shift_roster r ON r.user_id=u.id AND r.shift_date=?
    LEFT JOIN shifts s ON s.id=r.shift_id LEFT JOIN users a ON a.id=r.assigned_by
    WHERE u.department_id=? AND u.active=1 ${canViewTeam ? '' : 'AND u.id=?'} ORDER BY u.full_name`)
    .all(...(canViewTeam ? [date, deptId] : [date, deptId, req.user.id]));
  res.json({ date, department_id: deptId, rows });
});

r.post('/shifts', auth, async (req, res) => {
  const body = req.body || {}; const deptId = Number(body.department_id || req.user.department_id);
  if (!Number.isInteger(deptId) || deptId < 1 || !(await db.prepare('SELECT id FROM departments WHERE id=? AND active=1').get(deptId))) return res.status(400).json({ error: 'Valid department is required' });
  if (!canManageDept(req.user, deptId)) return res.status(403).json({ error: 'Only a supervisor, head or owner can configure shifts' });
  const name = String(body.name || '').trim(); const startsAt = validTime(String(body.starts_at || '')); const endsAt = validTime(String(body.ends_at || ''));
  if (!name || name.length > 80 || !startsAt || !endsAt || startsAt === endsAt) return res.status(400).json({ error: 'Enter a shift name and different valid start/end times' });
  try {
    const createdAt = now();
    const info = await db.prepare('INSERT INTO shifts (department_id,name,starts_at,ends_at,created_by,created_at) VALUES (?,?,?,?,?,?)')
      .run(deptId, name, startsAt, endsAt, req.user.id, createdAt);
    await audit(req.user.id, 'create', 'shift', info.lastInsertRowid, { department_id: deptId, name });
    const shift = await db.prepare('SELECT id, department_id, name, starts_at, ends_at FROM shifts WHERE id=?').get(info.lastInsertRowid);
    emitDept(deptId, 'roster:update', { department_id: deptId });
    return res.status(201).json(shift);
  } catch (error) { return res.status(conflict(error) ? 409 : 500).json({ error: conflict(error) ? 'A shift with this name already exists' : 'Could not create shift' }); }
});

r.post('/roster', auth, async (req, res) => {
  const body = req.body || {}; const userId = Number(body.user_id); const shiftId = Number(body.shift_id);
  if (!Number.isInteger(userId) || userId < 1 || !Number.isInteger(shiftId) || shiftId < 1) return res.status(400).json({ error: 'Employee and shift are required' });
  const date = String(body.shift_date || todayLocal()); const post = String(body.post || '').trim(); const note = String(body.note || '').trim();
  const user = await db.prepare('SELECT id, department_id FROM users WHERE id=? AND active=1').get(userId);
  if (!user) return res.status(404).json({ error: 'Active employee not found' });
  if (!canManageDept(req.user, user.department_id)) return res.status(403).json({ error: 'Only a supervisor, head or owner can assign a roster' });
  if (!validDate(date) || post.length < 1 || post.length > 120 || note.length > 500) return res.status(400).json({ error: 'Enter a valid date, post (up to 120 characters) and note (up to 500 characters)' });
  const shift = await db.prepare('SELECT id FROM shifts WHERE id=? AND department_id=? AND active=1').get(shiftId, user.department_id);
  if (!shift) return res.status(400).json({ error: 'Shift must be active in the employee department' });
  try {
    const createdAt = now();
    const info = await db.prepare('INSERT INTO shift_roster (department_id,user_id,shift_id,shift_date,post,note,assigned_by,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(user.department_id, user.id, shift.id, date, post, note || null, req.user.id, createdAt);
    await audit(req.user.id, 'assign', 'shift_roster', info.lastInsertRowid, { employee_id: user.id, shift_id: shift.id, shift_date: date, post, note: note || null });
    const row = await db.prepare(`SELECT r.*, u.full_name, s.name AS shift_name, s.starts_at, s.ends_at, a.full_name AS assigned_by_name
      FROM shift_roster r JOIN users u ON u.id=r.user_id JOIN shifts s ON s.id=r.shift_id LEFT JOIN users a ON a.id=r.assigned_by WHERE r.id=?`).get(info.lastInsertRowid);
    emitDept(user.department_id, 'roster:update', { department_id: user.department_id });
    return res.status(201).json(row);
  } catch (error) { return res.status(conflict(error) ? 409 : 500).json({ error: conflict(error) ? 'Employee already has a roster assignment for this date' : 'Could not assign roster' }); }
});

r.delete('/roster/:id', auth, async (req, res) => {
  const row = await db.prepare('SELECT id, department_id, user_id, shift_date FROM shift_roster WHERE id=?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Roster assignment not found' });
  if (!canManageDept(req.user, row.department_id)) return res.status(403).json({ error: 'Only a supervisor, head or owner can remove a roster assignment' });
  await db.prepare('DELETE FROM shift_roster WHERE id=?').run(row.id);
  await audit(req.user.id, 'remove', 'shift_roster', row.id, { employee_id: row.user_id, shift_date: row.shift_date });
  emitDept(row.department_id, 'roster:update', { department_id: row.department_id });
  res.json({ ok: true });
});

const LEAVE_TYPES = new Set(['annual', 'sick', 'personal', 'unpaid', 'other']);
const LEAVE_STATUSES = new Set(['pending', 'approved', 'rejected', 'cancelled']);

r.get('/leave', auth, async (req, res) => {
  const deptId = Number(req.query.dept || req.user.department_id);
  if (!Number.isInteger(deptId) || deptId < 1 || !canAccessDept(req.user, deptId)) return res.status(403).json({ error: 'No access to this department' });
  const status = String(req.query.status || '');
  if (status && !LEAVE_STATUSES.has(status)) return res.status(400).json({ error: 'Unknown leave status' });
  const canViewTeam = canManageDept(req.user, deptId) || req.user.role === 'auditor';
  const rows = await db.prepare(`SELECT l.*, u.full_name, u.role, d.full_name AS decided_by_name
    FROM leave_requests l JOIN users u ON u.id=l.user_id LEFT JOIN users d ON d.id=l.decided_by
    WHERE l.department_id=? ${canViewTeam ? '' : 'AND l.user_id=?'} ${status ? `AND l.status=?` : ''}
    ORDER BY CASE WHEN l.status='pending' THEN 0 ELSE 1 END, l.created_at DESC LIMIT 200`)
    .all(...[deptId, ...(!canViewTeam ? [req.user.id] : []), ...(status ? [status] : [])]);
  res.json({ department_id: deptId, rows });
});

r.post('/leave', auth, async (req, res) => {
  const body = req.body || {};
  const deptId = Number(req.user.department_id || body.department_id);
  const leaveType = String(body.leave_type || '');
  const startsOn = String(body.starts_on || ''); const endsOn = String(body.ends_on || '');
  const reason = String(body.reason || '').trim();
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors cannot request leave' });
  if (!Number.isInteger(deptId) || deptId < 1 || !canAccessDept(req.user, deptId)) return res.status(400).json({ error: 'Choose a valid department' });
  if (req.user.department_id !== deptId) return res.status(403).json({ error: 'You can only request leave in your own department' });
  if (!LEAVE_TYPES.has(leaveType) || !validDate(startsOn) || !validDate(endsOn) || startsOn > endsOn || !reason || reason.length > 1000) {
    return res.status(400).json({ error: 'Choose a leave type, valid date range, and reason (up to 1,000 characters)' });
  }
  if (!(await db.prepare('SELECT id FROM departments WHERE id=? AND active=1').get(deptId))) return res.status(400).json({ error: 'Department is not active' });
  let created;
  try {
    await db.transaction(async () => {
      // Serialize requests per employee so concurrent submissions cannot overlap.
      if (db.dialect === 'postgres') await db.prepare('SELECT pg_advisory_xact_lock(?)').get(req.user.id);
      const overlap = await db.prepare(`SELECT id FROM leave_requests WHERE user_id=? AND status IN ('pending','approved')
        AND starts_on<=? AND ends_on>=? LIMIT 1`).get(req.user.id, endsOn, startsOn);
      if (overlap) throw httpErr(409, 'This date range overlaps a pending or approved leave request');
      const at = now();
      const info = await db.prepare(`INSERT INTO leave_requests
        (department_id,user_id,leave_type,starts_on,ends_on,reason,status,created_at,updated_at)
        VALUES (?,?,?,?,?,?,'pending',?,?)`).run(deptId, req.user.id, leaveType, startsOn, endsOn, reason, at, at);
      created = await db.prepare(`SELECT l.*, u.full_name FROM leave_requests l JOIN users u ON u.id=l.user_id WHERE l.id=?`).get(info.lastInsertRowid);
      await audit(req.user.id, 'request', 'leave', created.id, { leave_type: leaveType, starts_on: startsOn, ends_on: endsOn });
    })();
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    return res.status(conflict(error) ? 409 : 500).json({ error: conflict(error) ? 'This leave request conflicts with an existing request' : 'Could not create leave request' });
  }
  emitDept(deptId, 'leave:update', { department_id: deptId });
  res.status(201).json(created);
});

r.post('/leave/:id/decision', auth, async (req, res) => {
  const body = req.body || {};
  const decision = String(body.decision || ''); const note = String(body.note || '').trim();
  if (!['approved', 'rejected'].includes(decision) || note.length > 1000 || (decision === 'rejected' && !note)) {
    return res.status(400).json({ error: 'Choose approve or reject; rejection requires a reason (up to 1,000 characters)' });
  }
  const request = await db.prepare('SELECT id, department_id, user_id, status FROM leave_requests WHERE id=?').get(req.params.id);
  if (!request) return res.status(404).json({ error: 'Leave request not found' });
  if (!canManageDept(req.user, request.department_id)) return res.status(403).json({ error: 'Only a supervisor, head or owner can decide leave requests' });
  if (request.user_id === req.user.id) return res.status(403).json({ error: 'You cannot approve or reject your own leave request' });
  if (request.status !== 'pending') return res.status(409).json({ error: 'This leave request has already been decided or cancelled' });
  const at = now(); let updated;
  await db.transaction(async () => {
    updated = await db.prepare(`UPDATE leave_requests SET status=?,decided_by=?,decided_at=?,decision_note=?,updated_at=?
      WHERE id=? AND status='pending'`).run(decision, req.user.id, at, note || null, at, request.id);
    if (updated.changes === 1) await audit(req.user.id, decision === 'approved' ? 'approve' : 'reject', 'leave', request.id, { note: note || null });
  })();
  if (updated.changes !== 1) return res.status(409).json({ error: 'This leave request was updated by another reviewer' });
  emitDept(request.department_id, 'leave:update', { department_id: request.department_id });
  res.json({ ok: true, status: decision });
});

r.post('/leave/:id/cancel', auth, async (req, res) => {
  const request = await db.prepare('SELECT id, department_id, user_id, status FROM leave_requests WHERE id=?').get(req.params.id);
  if (!request) return res.status(404).json({ error: 'Leave request not found' });
  if (request.user_id !== req.user.id) return res.status(403).json({ error: 'You can only cancel your own leave request' });
  if (request.status !== 'pending') return res.status(409).json({ error: 'Only pending leave requests can be cancelled' });
  const at = now(); let updated;
  await db.transaction(async () => {
    updated = await db.prepare(`UPDATE leave_requests SET status='cancelled',updated_at=? WHERE id=? AND status='pending'`).run(at, request.id);
    if (updated.changes === 1) await audit(req.user.id, 'cancel', 'leave', request.id);
  })();
  if (updated.changes !== 1) return res.status(409).json({ error: 'This leave request was updated by another user' });
  emitDept(request.department_id, 'leave:update', { department_id: request.department_id });
  res.json({ ok: true });
});

module.exports = r;
