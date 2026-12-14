const crypto = require('node:crypto');
const asyncRouter = require('../async-router');
const { db, now, audit } = require('../db');
const { auth, canAccessDept, canManageDept } = require('../auth');
const { emitDept } = require('../realtime');
const { departmentHasModule } = require('../department-modules');

const r = asyncRouter();
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const conflict = (error) => error.code === '23505' || String(error.code || '').startsWith('SQLITE_CONSTRAINT');
const isSecurity = (deptId) => departmentHasModule(deptId, 'security');
const checkDeptAccess = (user, deptId) => Number.isInteger(deptId) && deptId > 0 && canAccessDept(user, deptId);
const selectRound = (id) => db.prepare(`SELECT r.*,u.full_name AS officer_name FROM patrol_rounds r
  JOIN users u ON u.id=r.user_id WHERE r.id=?`);

r.get('/patrol', auth, async (req, res) => {
  const deptId = Number(req.query.dept || req.user.department_id);
  if (!checkDeptAccess(req.user, deptId)) return res.status(403).json({ error: 'No access to this department' });
  if (!(await isSecurity(deptId))) return res.status(404).json({ error: 'Patrol workflow is available in the Security department' });
  const teamView = canManageDept(req.user, deptId);
  const [checkpoints, rounds, alerts] = await Promise.all([
    db.prepare('SELECT id,name,code,sequence,active FROM patrol_checkpoints WHERE department_id=? ORDER BY sequence').all(deptId),
    db.prepare(`SELECT r.*,u.full_name AS officer_name FROM patrol_rounds r JOIN users u ON u.id=r.user_id
      WHERE r.department_id=? ${teamView ? '' : 'AND r.user_id=?'} ORDER BY r.started_at DESC LIMIT 50`)
      .all(...(teamView ? [deptId] : [deptId, req.user.id])),
    db.prepare(`SELECT a.*, m.name AS missed_checkpoint_name, o.name AS observed_checkpoint_name,
        r.user_id AS officer_id, u.full_name AS officer_name, b.full_name AS reported_by_name, d.full_name AS resolved_by_name
      FROM patrol_alerts a JOIN patrol_checkpoints m ON m.id=a.missed_checkpoint_id
      JOIN patrol_checkpoints o ON o.id=a.observed_checkpoint_id JOIN patrol_rounds r ON r.id=a.round_id
      JOIN users u ON u.id=r.user_id JOIN users b ON b.id=a.reported_by LEFT JOIN users d ON d.id=a.resolved_by
      WHERE a.department_id=? ${teamView ? '' : 'AND r.user_id=?'} ORDER BY CASE WHEN a.status='open' THEN 0 ELSE 1 END,a.created_at DESC LIMIT 100`)
      .all(...(teamView ? [deptId] : [deptId, req.user.id])),
  ]);
  for (const round of rounds) {
    round.scans = await db.prepare(`SELECT s.checkpoint_id,s.sequence,s.scanned_at,c.name AS checkpoint_name FROM patrol_scans s
      JOIN patrol_checkpoints c ON c.id=s.checkpoint_id WHERE s.round_id=? ORDER BY s.sequence`).all(round.id);
    round.next_checkpoint = round.status === 'in_progress'
      ? checkpoints.find((checkpoint) => checkpoint.active && !round.scans.some((scan) => scan.checkpoint_id === checkpoint.id)) || null
      : null;
  }
  res.json({ department_id: deptId, checkpoints, rounds, alerts });
});

r.post('/patrol/checkpoints', auth, async (req, res) => {
  const body = req.body || {}; const deptId = Number(body.department_id || req.user.department_id);
  const name = String(body.name || '').trim(); const sequence = Number(body.sequence);
  if (!checkDeptAccess(req.user, deptId)) return res.status(403).json({ error: 'No access to this department' });
  if (!(await isSecurity(deptId))) return res.status(404).json({ error: 'Security module is not enabled for this department', code: 'department_module_disabled' });
  if (!canManageDept(req.user, deptId)) return res.status(403).json({ error: 'Only a Security supervisor, head or owner can configure checkpoints' });
  if (!name || name.length > 100 || !Number.isInteger(sequence) || sequence < 1 || sequence > 100) return res.status(400).json({ error: 'Enter a checkpoint name and sequence from 1 to 100' });
  const current = await db.prepare('SELECT COUNT(*) AS count FROM patrol_checkpoints WHERE department_id=? AND active=1').get(deptId);
  if (Number(current.count) >= 100) return res.status(400).json({ error: 'A patrol can contain up to 100 checkpoints' });
  const code = crypto.randomBytes(6).toString('hex').toUpperCase(); const at = now();
  try {
    const info = await db.prepare('INSERT INTO patrol_checkpoints (department_id,name,code,sequence,created_by,created_at) VALUES (?,?,?,?,?,?)')
      .run(deptId, name, code, sequence, req.user.id, at);
    await audit(req.user.id, 'patrol_checkpoint_create', 'patrol_checkpoint', info.lastInsertRowid, { name, sequence });
    emitDept(deptId, 'patrol:update', { department_id: deptId });
    return res.status(201).json({ id: info.lastInsertRowid, department_id: deptId, name, code, sequence, active: 1 });
  } catch (error) { return res.status(conflict(error) ? 409 : 500).json({ error: conflict(error) ? 'That checkpoint sequence already exists' : 'Could not create checkpoint' }); }
});

r.post('/patrol/rounds', auth, async (req, res) => {
  const deptId = Number((req.body || {}).department_id || req.user.department_id);
  if (!checkDeptAccess(req.user, deptId)) return res.status(403).json({ error: 'No access to this department' });
  if (!(await isSecurity(deptId))) return res.status(404).json({ error: 'Security module is not enabled for this department', code: 'department_module_disabled' });
  if (req.user.role === 'auditor' || req.user.department_id !== deptId) return res.status(403).json({ error: 'Patrol rounds can only be started by a Security employee' });
  const first = await db.prepare('SELECT id FROM patrol_checkpoints WHERE department_id=? AND active=1 ORDER BY sequence LIMIT 1').get(deptId);
  if (!first) return res.status(400).json({ error: 'Add at least one active checkpoint before starting a patrol' });
  try {
    const at = now(); let round;
    await db.transaction(async () => {
      const info = await db.prepare(`INSERT INTO patrol_rounds (department_id,user_id,status,started_at,created_at) VALUES (?,?,'in_progress',?,?)`)
        .run(deptId, req.user.id, at, at);
      round = await selectRound(info.lastInsertRowid).get(info.lastInsertRowid);
      await audit(req.user.id, 'patrol_start', 'patrol_round', round.id, { department_id: deptId });
    })();
    emitDept(deptId, 'patrol:update', { department_id: deptId });
    return res.status(201).json({ ...round, next_checkpoint: first });
  } catch (error) { return res.status(conflict(error) ? 409 : 500).json({ error: conflict(error) ? 'You already have a patrol in progress' : 'Could not start patrol' }); }
});

r.post('/patrol/rounds/:id/scan', auth, async (req, res) => {
  const round = await selectRound(req.params.id).get(req.params.id);
  if (!round) return res.status(404).json({ error: 'Patrol round not found' });
  if (!checkDeptAccess(req.user, Number(round.department_id))) return res.status(403).json({ error: 'No access to this patrol' });
  if (!(await isSecurity(Number(round.department_id)))) return res.status(404).json({ error: 'Security module is not enabled for this department', code: 'department_module_disabled' });
  if (round.user_id !== req.user.id && !canManageDept(req.user, round.department_id)) return res.status(403).json({ error: 'Only the patrol officer or Security supervisor can record scans' });
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors cannot scan checkpoints' });
  if (round.status !== 'in_progress') return res.status(409).json({ error: 'This patrol is not in progress' });
  let code = String((req.body || {}).code || '').trim().toUpperCase();
  code = code.replace(/^EMS-PATROL:/, '');
  if (!/^[A-F0-9]{12}$/.test(code)) return res.status(400).json({ error: 'Scan or enter a valid EMS-PATROL checkpoint code' });
  const observed = await db.prepare('SELECT id,name,sequence FROM patrol_checkpoints WHERE department_id=? AND code=? AND active=1').get(round.department_id, code);
  if (!observed) return res.status(404).json({ error: 'Active checkpoint code not found in this Security department' });
  let result;
  await db.transaction(async () => {
    if (db.dialect === 'postgres') await db.prepare('SELECT pg_advisory_xact_lock(?)').get(round.id);
    const already = await db.prepare('SELECT id FROM patrol_scans WHERE round_id=? AND checkpoint_id=?').get(round.id, observed.id);
    if (already) { result = { error: 'This checkpoint was already scanned in the patrol', status: 409 }; return; }
    const expected = await db.prepare(`SELECT c.id,c.name,c.code,c.sequence FROM patrol_checkpoints c
      LEFT JOIN patrol_scans s ON s.round_id=? AND s.checkpoint_id=c.id
      WHERE c.department_id=? AND c.active=1 AND s.id IS NULL ORDER BY c.sequence LIMIT 1`).get(round.id, round.department_id);
    if (!expected) { result = { error: 'All active checkpoints have already been scanned', status: 409 }; return; }
    if (observed.id !== expected.id) {
      if (observed.sequence < expected.sequence) { result = { error: 'Checkpoint is out of sequence', status: 409 }; return; }
      const existing = await db.prepare("SELECT id FROM patrol_alerts WHERE round_id=? AND missed_checkpoint_id=? AND status='open'").get(round.id, expected.id);
      let alertId = existing && existing.id;
      if (!alertId) {
        const info = await db.prepare(`INSERT INTO patrol_alerts
          (department_id,round_id,missed_checkpoint_id,observed_checkpoint_id,reported_by,status,created_at)
          VALUES (?,?,?,?,?,'open',?)`).run(round.department_id, round.id, expected.id, observed.id, req.user.id, now());
        alertId = info.lastInsertRowid;
        await audit(req.user.id, 'patrol_checkpoint_missed', 'patrol_alert', alertId, { round_id: round.id, missed_checkpoint_id: expected.id, observed_checkpoint_id: observed.id });
      }
      result = { error: `Checkpoint ${expected.sequence} was missed; scan ${expected.name} before continuing`, status: 409, alert: { id: alertId, missed_checkpoint: expected.name, observed_checkpoint: observed.name } };
      return;
    }
    const at = now();
    const info = await db.prepare('INSERT INTO patrol_scans (round_id,department_id,checkpoint_id,user_id,sequence,scanned_at) VALUES (?,?,?,?,?,?)')
      .run(round.id, round.department_id, expected.id, req.user.id, expected.sequence, at);
    await audit(req.user.id, 'patrol_checkpoint_scan', 'patrol_round', round.id, { checkpoint_id: expected.id, sequence: expected.sequence });
    const next = await db.prepare(`SELECT c.id,c.name,c.code,c.sequence FROM patrol_checkpoints c
      LEFT JOIN patrol_scans s ON s.round_id=? AND s.checkpoint_id=c.id
      WHERE c.department_id=? AND c.active=1 AND s.id IS NULL ORDER BY c.sequence LIMIT 1`).get(round.id, round.department_id);
    let completed = false;
    if (!next) {
      const updated = await db.prepare(`UPDATE patrol_rounds SET status='completed',completed_at=? WHERE id=? AND status='in_progress'`).run(at, round.id);
      completed = updated.changes === 1;
      if (completed) await audit(req.user.id, 'patrol_complete', 'patrol_round', round.id);
    }
    result = { status: 201, scan: { id: info.lastInsertRowid, checkpoint_id: expected.id, checkpoint_name: expected.name, sequence: expected.sequence, scanned_at: at }, next_checkpoint: next || null, completed };
  })();
  emitDept(round.department_id, 'patrol:update', { department_id: round.department_id });
  if (result.error) return res.status(result.status).json({ error: result.error, ...(result.alert ? { alert: result.alert } : {}) });
  res.status(result.status).json(result);
});

r.post('/patrol/rounds/:id/cancel', auth, async (req, res) => {
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
  const reason = String((req.body || {}).reason || '').trim();
  if (!reason || reason.length > 500) return res.status(400).json({ error: 'Enter a cancellation reason up to 500 characters' });
  const round = await db.prepare('SELECT id,department_id,user_id,status FROM patrol_rounds WHERE id=?').get(req.params.id);
  if (!round) return res.status(404).json({ error: 'Patrol round not found' });
  if (!canAccessDept(req.user, round.department_id)) return res.status(403).json({ error: 'No access to this patrol' });
  if (!(await isSecurity(round.department_id))) return res.status(404).json({ error: 'Security module is not enabled for this department', code: 'department_module_disabled' });
  if (round.user_id !== req.user.id && !canManageDept(req.user, round.department_id)) return res.status(403).json({ error: 'Only the patrol officer or Security supervisor can cancel this patrol' });
  if (round.status !== 'in_progress') return res.status(409).json({ error: 'This patrol is no longer in progress' });
  const changed = await db.prepare(`UPDATE patrol_rounds SET status='cancelled',completed_at=? WHERE id=? AND status='in_progress'`).run(now(), round.id);
  if (changed.changes !== 1) return res.status(409).json({ error: 'Patrol round was updated by another user' });
  await audit(req.user.id, 'patrol_cancel', 'patrol_round', round.id, { reason });
  emitDept(round.department_id, 'patrol:update', { department_id: round.department_id });
  res.json({ ok: true });
});

r.post('/patrol/alerts/:id/resolve', auth, async (req, res) => {
  const note = String((req.body || {}).note || '').trim();
  if (!note || note.length > 500) return res.status(400).json({ error: 'Enter a resolution note up to 500 characters' });
  const alert = await db.prepare('SELECT id,department_id,status FROM patrol_alerts WHERE id=?').get(req.params.id);
  if (!alert) return res.status(404).json({ error: 'Patrol alert not found' });
  if (!canAccessDept(req.user, alert.department_id)) return res.status(403).json({ error: 'No access to this patrol alert' });
  if (!(await isSecurity(alert.department_id))) return res.status(404).json({ error: 'Security module is not enabled for this department', code: 'department_module_disabled' });
  if (!canManageDept(req.user, alert.department_id)) return res.status(403).json({ error: 'Only a Security supervisor, head or owner can resolve alerts' });
  if (alert.status !== 'open') return res.status(409).json({ error: 'This alert is already resolved' });
  const at = now(); let changed;
  await db.transaction(async () => {
    changed = await db.prepare(`UPDATE patrol_alerts SET status='resolved',resolution_note=?,resolved_by=?,resolved_at=? WHERE id=? AND status='open'`)
      .run(note, req.user.id, at, alert.id);
    if (changed.changes === 1) await audit(req.user.id, 'patrol_alert_resolve', 'patrol_alert', alert.id, { note });
  })();
  if (changed.changes !== 1) return res.status(409).json({ error: 'Alert was updated by another reviewer' });
  emitDept(alert.department_id, 'patrol:update', { department_id: alert.department_id });
  res.json({ ok: true });
});

module.exports = r;
