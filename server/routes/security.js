const crypto = require('node:crypto');
const asyncRouter = require('../async-router');
const { db, now, audit } = require('../db');
const { auth, canAccessDept, canManageDept } = require('../auth');
const { emitDept } = require('../realtime');
const { departmentHasModule } = require('../department-modules');

const r = asyncRouter();
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const conflict = (error) => error.code === '23505' || String(error.code || '').startsWith('SQLITE_CONSTRAINT');
const gatePass = () => crypto.randomBytes(4).toString('hex').toUpperCase();
async function activeSecurityDepartment(deptId) {
  const department = await db.prepare('SELECT id FROM departments WHERE id=? AND active=1').get(deptId);
  return Boolean(department && await departmentHasModule(department.id, 'security'));
}

async function getVisitor(id) {
  return db.prepare(`SELECT v.*, h.full_name AS host_name, c.full_name AS created_by_name,
      d.full_name AS decision_by_name, ci.full_name AS checked_in_by_name, co.full_name AS checked_out_by_name
    FROM visitors v JOIN users h ON h.id=v.host_user_id JOIN users c ON c.id=v.created_by
    LEFT JOIN users d ON d.id=v.decision_by LEFT JOIN users ci ON ci.id=v.checked_in_by
    LEFT JOIN users co ON co.id=v.checked_out_by WHERE v.id=?`).get(id);
}

r.get('/visitors', auth, async (req, res) => {
  const deptId = Number(req.query.dept || req.user.department_id);
  if (!Number.isInteger(deptId) || deptId < 1 || !canAccessDept(req.user, deptId)) return res.status(403).json({ error: 'No access to this department' });
  if (!await activeSecurityDepartment(deptId)) return res.status(404).json({
    error: 'Security module is not enabled for this department',
    code: 'department_module_disabled',
  });
  const rows = await db.prepare(`SELECT v.*, h.full_name AS host_name, c.full_name AS created_by_name,
      d.full_name AS decision_by_name, ci.full_name AS checked_in_by_name, co.full_name AS checked_out_by_name
    FROM visitors v JOIN users h ON h.id=v.host_user_id JOIN users c ON c.id=v.created_by
    LEFT JOIN users d ON d.id=v.decision_by LEFT JOIN users ci ON ci.id=v.checked_in_by
    LEFT JOIN users co ON co.id=v.checked_out_by WHERE v.department_id=?
    ORDER BY CASE WHEN v.status IN ('pending','approved','checked_in') THEN 0 ELSE 1 END, v.created_at DESC LIMIT 200`).all(deptId);
  res.json({ department_id: deptId, rows });
});

r.get('/visitor-approvals', auth, async (req, res) => {
  const candidates = await db.prepare(`SELECT v.*, h.full_name AS host_name, c.full_name AS created_by_name, dep.name AS department_name
    FROM visitors v JOIN users h ON h.id=v.host_user_id JOIN users c ON c.id=v.created_by
    JOIN departments dep ON dep.id=v.department_id WHERE v.host_user_id=? AND v.status='pending'
    ORDER BY v.created_at ASC LIMIT 100`).all(req.user.id);
  const rows = [];
  for (const candidate of candidates) {
    if (canAccessDept(req.user, candidate.department_id)
      && await activeSecurityDepartment(candidate.department_id)) rows.push(candidate);
  }
  res.json(rows);
});

r.post('/visitors', auth, async (req, res) => {
  const body = req.body || {};
  const deptId = Number(body.department_id || req.user.department_id);
  const visitorName = String(body.visitor_name || '').trim();
  const idNumber = String(body.id_number || '').trim(); const phone = String(body.phone || '').trim();
  const purpose = String(body.purpose || '').trim(); const vehicle = String(body.vehicle_no || '').trim();
  const hostId = Number(body.host_user_id);
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors cannot create visitor requests' });
  if (!Number.isInteger(deptId) || deptId < 1 || !canAccessDept(req.user, deptId)) return res.status(403).json({ error: 'No access to this department' });
  if (!await activeSecurityDepartment(deptId)) return res.status(404).json({
    error: 'Security module is not enabled for this department',
    code: 'department_module_disabled',
  });
  if (req.user.department_id !== deptId && req.user.role !== 'owner') return res.status(403).json({ error: 'Create visitor requests from your own department' });
  if (!visitorName || visitorName.length > 120 || idNumber.length > 60 || phone.length > 40 || !purpose || purpose.length > 500 || vehicle.length > 40 || !Number.isInteger(hostId) || hostId < 1) {
    return res.status(400).json({ error: 'Enter a visitor name, purpose, valid host and optional ID, phone or vehicle details within their limits' });
  }
  const host = await db.prepare("SELECT id FROM users WHERE id=? AND department_id=? AND active=1 AND role<>'auditor'").get(hostId, deptId);
  if (!host) return res.status(400).json({ error: 'Host must be an active non-auditor employee in Security' });
  if (host.id === req.user.id) return res.status(400).json({ error: 'Choose another employee as the host so they can approve the visit' });
  const at = now(); let id;
  try {
    await db.transaction(async () => {
      const info = await db.prepare(`INSERT INTO visitors
        (department_id,visitor_name,id_number,phone,purpose,vehicle_no,host_user_id,created_by,status,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?, 'pending',?,?)`).run(deptId, visitorName, idNumber || null, phone || null, purpose, vehicle || null, host.id, req.user.id, at, at);
      id = info.lastInsertRowid;
      await audit(req.user.id, 'visitor_request', 'visitor', id, { host_user_id: host.id });
    })();
  } catch (error) { return res.status(conflict(error) ? 409 : 500).json({ error: conflict(error) ? 'Could not create duplicate visitor request' : 'Could not create visitor request' }); }
  emitDept(deptId, 'visitor:update', { department_id: deptId });
  const visitor = await getVisitor(id);
  res.status(201).json(visitor);
});

r.post('/visitors/:id/decision', auth, async (req, res) => {
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
  const decision = String((req.body || {}).decision || ''); const note = String((req.body || {}).note || '').trim();
  if (!['approved', 'rejected'].includes(decision) || note.length > 500 || (decision === 'rejected' && !note)) return res.status(400).json({ error: 'Choose approve or reject; rejection requires a reason (up to 500 characters)' });
  const visitor = await db.prepare('SELECT id,department_id,host_user_id,status FROM visitors WHERE id=?').get(req.params.id);
  if (!visitor) return res.status(404).json({ error: 'Visitor request not found' });
  if (req.user.id !== visitor.host_user_id && !canManageDept(req.user, visitor.department_id)) return res.status(403).json({ error: 'Only the assigned host or Security supervisor can review this request' });
  if (!await activeSecurityDepartment(visitor.department_id)) return res.status(404).json({ error: 'Security module is not enabled for this department', code: 'department_module_disabled' });
  if (visitor.status !== 'pending') return res.status(409).json({ error: 'Visitor request is no longer pending' });
  const at = now(); const pass = decision === 'approved' ? gatePass() : null; let changed;
  await db.transaction(async () => {
    changed = await db.prepare(`UPDATE visitors SET status=?,gate_pass=?,decision_by=?,decision_at=?,decision_note=?,updated_at=?
      WHERE id=? AND status='pending'`).run(decision, pass, req.user.id, at, note || null, at, visitor.id);
    if (changed.changes === 1) await audit(req.user.id, `visitor_${decision}`, 'visitor', visitor.id, { note: note || null });
  })();
  if (changed.changes !== 1) return res.status(409).json({ error: 'Visitor request was updated by another reviewer' });
  emitDept(visitor.department_id, 'visitor:update', { department_id: visitor.department_id });
  res.json(await getVisitor(visitor.id));
});

r.post('/visitors/:id/check-in', auth, async (req, res) => {
  const visitor = await db.prepare('SELECT id,department_id,status FROM visitors WHERE id=?').get(req.params.id);
  if (!visitor) return res.status(404).json({ error: 'Visitor request not found' });
  if (!canManageDept(req.user, visitor.department_id)) return res.status(403).json({ error: 'Only Security supervisor, head or owner can check visitors in' });
  if (!await activeSecurityDepartment(visitor.department_id)) return res.status(404).json({ error: 'Security module is not enabled for this department', code: 'department_module_disabled' });
  if (visitor.status !== 'approved') return res.status(409).json({ error: 'Only an approved visitor can be checked in' });
  const at = now(); let changed;
  await db.transaction(async () => {
    changed = await db.prepare(`UPDATE visitors SET status='checked_in',checked_in_by=?,checked_in_at=?,updated_at=? WHERE id=? AND status='approved'`).run(req.user.id, at, at, visitor.id);
    if (changed.changes === 1) await audit(req.user.id, 'visitor_check_in', 'visitor', visitor.id);
  })();
  if (changed.changes !== 1) return res.status(409).json({ error: 'Visitor was updated by another operator' });
  emitDept(visitor.department_id, 'visitor:update', { department_id: visitor.department_id });
  res.json(await getVisitor(visitor.id));
});

r.post('/visitors/:id/check-out', auth, async (req, res) => {
  const visitor = await db.prepare('SELECT id,department_id,status FROM visitors WHERE id=?').get(req.params.id);
  if (!visitor) return res.status(404).json({ error: 'Visitor request not found' });
  if (!canManageDept(req.user, visitor.department_id)) return res.status(403).json({ error: 'Only Security supervisor, head or owner can check visitors out' });
  if (!await activeSecurityDepartment(visitor.department_id)) return res.status(404).json({ error: 'Security module is not enabled for this department', code: 'department_module_disabled' });
  if (visitor.status !== 'checked_in') return res.status(409).json({ error: 'Visitor must be checked in before check-out' });
  const at = now(); let changed;
  await db.transaction(async () => {
    changed = await db.prepare(`UPDATE visitors SET status='checked_out',checked_out_by=?,checked_out_at=?,updated_at=? WHERE id=? AND status='checked_in'`).run(req.user.id, at, at, visitor.id);
    if (changed.changes === 1) await audit(req.user.id, 'visitor_check_out', 'visitor', visitor.id);
  })();
  if (changed.changes !== 1) return res.status(409).json({ error: 'Visitor was updated by another operator' });
  emitDept(visitor.department_id, 'visitor:update', { department_id: visitor.department_id });
  res.json(await getVisitor(visitor.id));
});

module.exports = r;
