const asyncRouter = require('../async-router');
const { db, now, audit } = require('../db');
const { auth, canAccessDept, canManageDept, seesAllDepts } = require('../auth');
const { emitDept, emitTaskUpdate, emitOrg } = require('../realtime');
const { departmentHasModule, departmentForModule } = require('../department-modules');

const r = asyncRouter();
const INCIDENT_TYPES = new Set(['theft', 'trespass', 'fire', 'fight', 'suspicious', 'damage', 'other']);
const SEVERITIES = new Set(['low', 'medium', 'high', 'critical']);
const PRIORITY_BY_SEVERITY = { critical: 'urgent', high: 'high', medium: 'normal', low: 'low' };

const validId = (value) => Number.isInteger(Number(value)) && Number(value) > 0;
async function activeSecDept(deptId) {
  const department = await db.prepare('SELECT id FROM departments WHERE id=? AND active=1').get(deptId);
  return Boolean(department && await departmentHasModule(department.id, 'security'));
}

async function requireSecRead(req, res) {
  const deptId = Number(req.query.dept || req.user.department_id);
  if (!validId(deptId) || !canAccessDept(req.user, deptId)) {
    res.status(403).json({ error: 'No access to this department' });
    return null;
  }
  if (!(await activeSecDept(deptId))) {
    res.status(404).json({ error: 'Security module is not enabled for this department', code: 'department_module_disabled' });
    return null;
  }
  return deptId;
}

async function requireSecWrite(req, res) {
  if (req.user.role === 'auditor') {
    res.status(403).json({ error: 'Auditors have read-only access' });
    return null;
  }
  const deptId = Number(req.query.dept || (req.body || {}).department_id || req.user.department_id);
  if (!validId(deptId) || !canAccessDept(req.user, deptId)) {
    res.status(403).json({ error: 'No access to this department' });
    return null;
  }
  if (!(await activeSecDept(deptId))) {
    res.status(404).json({ error: 'Security module is not enabled for this department', code: 'department_module_disabled' });
    return null;
  }
  if (req.user.department_id !== deptId && req.user.role !== 'owner') {
    res.status(403).json({ error: 'Perform Security operations from the Security department' });
    return null;
  }
  return deptId;
}

// ---------------- Shift Handover ----------------
const selectHandover = `SELECT h.*, s.name AS shift_name,
    ou.full_name AS outgoing_name, iu.full_name AS incoming_name, au.full_name AS acknowledged_by_name
  FROM shift_handovers h
  LEFT JOIN shifts s ON s.id=h.shift_id
  JOIN users ou ON ou.id=h.outgoing_user_id
  LEFT JOIN users iu ON iu.id=h.incoming_user_id
  LEFT JOIN users au ON au.id=h.acknowledged_by`;

r.get('/security/handovers', auth, async (req, res) => {
  const deptId = await requireSecRead(req, res); if (!deptId) return;
  const rows = await db.prepare(`${selectHandover} WHERE h.department_id=?
    ORDER BY CASE WHEN h.status='pending' THEN 0 ELSE 1 END, h.created_at DESC LIMIT 100`).all(deptId);
  res.json({ department_id: deptId, rows });
});

r.post('/security/handovers', auth, async (req, res) => {
  const deptId = await requireSecWrite(req, res); if (!deptId) return;
  const body = req.body || {};
  const summary = String(body.summary || '').trim();
  const keysEquipment = String(body.keys_equipment || '').trim();
  const pendingIssues = String(body.pending_issues || '').trim();
  const shiftId = body.shift_id ? Number(body.shift_id) : null;
  const incomingId = body.incoming_user_id ? Number(body.incoming_user_id) : null;
  if (!summary || summary.length > 1000 || keysEquipment.length > 500 || pendingIssues.length > 1000) {
    return res.status(400).json({ error: 'Enter a handover summary (up to 1,000 characters) and valid equipment/issues notes' });
  }
  if (shiftId !== null) {
    const shift = await db.prepare('SELECT id FROM shifts WHERE id=? AND department_id=? AND active=1').get(shiftId, deptId);
    if (!shift) return res.status(400).json({ error: 'Shift must be active in Security' });
  }
  if (incomingId !== null) {
    if (incomingId === req.user.id) return res.status(400).json({ error: 'Incoming officer cannot be the outgoing officer' });
    const incoming = await db.prepare("SELECT id FROM users WHERE id=? AND department_id=? AND active=1 AND role<>'auditor'").get(incomingId, deptId);
    if (!incoming) return res.status(400).json({ error: 'Incoming officer must be an active Security employee' });
  }
  const at = now();
  const info = await db.prepare(`INSERT INTO shift_handovers
    (department_id,shift_id,outgoing_user_id,incoming_user_id,summary,keys_equipment,pending_issues,status,created_at)
    VALUES (?,?,?,?,?,?,?,'pending',?)`)
    .run(deptId, shiftId, req.user.id, incomingId, summary, keysEquipment || null, pendingIssues || null, at);
  await audit(req.user.id, 'handover_create', 'shift_handover', info.lastInsertRowid, { shift_id: shiftId, incoming_user_id: incomingId });
  const row = await db.prepare(`${selectHandover} WHERE h.id=?`).get(info.lastInsertRowid);
  emitDept(deptId, 'handover:update', { department_id: deptId, id: row.id });
  res.status(201).json(row);
});

r.post('/security/handovers/:id/ack', auth, async (req, res) => {
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
  const handover = await db.prepare('SELECT * FROM shift_handovers WHERE id=?').get(req.params.id);
  if (!handover) return res.status(404).json({ error: 'Shift handover not found' });
  if (!canAccessDept(req.user, handover.department_id)) return res.status(403).json({ error: 'No access to this handover' });
  if (!(await activeSecDept(handover.department_id))) return res.status(404).json({ error: 'Security module is not enabled for this department', code: 'department_module_disabled' });
  if (req.user.id === handover.outgoing_user_id) return res.status(403).json({ error: 'Outgoing officer cannot acknowledge their own handover' });
  if (handover.incoming_user_id && req.user.id !== handover.incoming_user_id && !canManageDept(req.user, handover.department_id)) {
    return res.status(403).json({ error: 'Only the designated incoming officer or Security supervisor can acknowledge this handover' });
  }
  if (handover.status !== 'pending') return res.status(409).json({ error: 'This shift handover is already acknowledged' });
  const ackNote = String((req.body || {}).ack_note || '').trim();
  if (ackNote.length > 500) return res.status(400).json({ error: 'Acknowledgement note must be 500 characters or fewer' });
  const at = now(); let changed;
  await db.transaction(async () => {
    changed = await db.prepare(`UPDATE shift_handovers SET status='acknowledged',acknowledged_by=?,acknowledged_at=?,ack_note=?
      WHERE id=? AND status='pending'`).run(req.user.id, at, ackNote || null, handover.id);
    if (changed.changes === 1) await audit(req.user.id, 'handover_ack', 'shift_handover', handover.id, { note: ackNote || null });
  })();
  if (changed.changes !== 1) return res.status(409).json({ error: 'Handover was updated by another user' });
  const row = await db.prepare(`${selectHandover} WHERE h.id=?`).get(handover.id);
  emitDept(handover.department_id, 'handover:update', { department_id: handover.department_id, id: handover.id });
  res.json(row);
});

// ---------------- Security Incidents -> Auto-Task ----------------
const selectIncident = `SELECT i.*, ru.full_name AS reported_by_name, su.full_name AS resolved_by_name,
    t.status AS task_status, t.progress AS task_progress, t.assignee_id AS task_assignee_id, au.full_name AS task_assignee_name
  FROM security_incidents i
  JOIN users ru ON ru.id=i.reported_by
  LEFT JOIN users su ON su.id=i.resolved_by
  LEFT JOIN tasks t ON t.id=i.task_id
  LEFT JOIN users au ON au.id=t.assignee_id`;

r.get('/security/incidents', auth, async (req, res) => {
  const deptId = await requireSecRead(req, res); if (!deptId) return;
  const rows = await db.prepare(`${selectIncident} WHERE i.department_id=?
    ORDER BY CASE WHEN i.status='open' THEN 0 ELSE 1 END, i.created_at DESC LIMIT 100`).all(deptId);
  res.json({ department_id: deptId, rows });
});

r.post('/security/incidents', auth, async (req, res) => {
  const deptId = await requireSecWrite(req, res); if (!deptId) return;
  const body = req.body || {};
  const incidentType = String(body.incident_type || '').trim().toLowerCase();
  const severity = String(body.severity || 'medium').trim().toLowerCase();
  const location = String(body.location || '').trim();
  const description = String(body.description || '').trim();
  if (!INCIDENT_TYPES.has(incidentType) || !SEVERITIES.has(severity) || !location || location.length > 120 || !description || description.length > 2000) {
    return res.status(400).json({ error: 'Choose incident type, severity, location (up to 120 chars), and description (up to 2,000 chars)' });
  }

  let assigneeId = body.assignee_id ? Number(body.assignee_id) : null;
  if (assigneeId !== null) {
    if (!canManageDept(req.user, deptId)) return res.status(403).json({ error: 'Only a Security supervisor, head or owner can choose a specific assignee' });
    const au = await db.prepare("SELECT id FROM users WHERE id=? AND department_id=? AND active=1 AND role<>'auditor'").get(assigneeId, deptId);
    if (!au) return res.status(400).json({ error: 'Assignee must be an active Security employee' });
  } else {
    const sup = await db.prepare(`SELECT id FROM users WHERE department_id=? AND active=1 AND role IN ('supervisor','head')
      ORDER BY CASE role WHEN 'supervisor' THEN 0 ELSE 1 END, id LIMIT 1`).get(deptId);
    assigneeId = sup ? sup.id : req.user.id;
  }

  const at = now();
  const priority = PRIORITY_BY_SEVERITY[severity] || 'normal';
  const taskTitle = `[Incident] ${incidentType}: ${location}`.slice(0, 200);
  let incidentId; let taskId;
  await db.transaction(async () => {
    const taskInfo = await db.prepare(`INSERT INTO tasks
      (title,description,department_id,assigner_id,assignee_id,priority,custom,created_at,updated_at)
      VALUES (?,?,?,?,?,?,'{}',?,?)`)
      .run(taskTitle, description, deptId, req.user.id, assigneeId, priority, at, at);
    taskId = taskInfo.lastInsertRowid;
    await db.prepare('INSERT INTO task_events (task_id,user_id,type,from_status,to_status,progress,note,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(taskId, req.user.id, 'created', null, 'not_started', 0, `Auto-created from Security incident (${severity})`, at);
    const incInfo = await db.prepare(`INSERT INTO security_incidents
      (department_id,reported_by,incident_type,severity,location,description,task_id,status,created_at)
      VALUES (?,?,?,?,?,?,?,'open',?)`)
      .run(deptId, req.user.id, incidentType, severity, location, description, taskId, at);
    incidentId = incInfo.lastInsertRowid;
    await audit(req.user.id, 'incident_report', 'security_incident', incidentId, { incident_type: incidentType, severity, task_id: taskId });
  })();

  const [task] = await db.prepare(`SELECT t.*, a.full_name AS assignee_name, s.full_name AS assigner_name
    FROM tasks t LEFT JOIN users a ON a.id=t.assignee_id LEFT JOIN users s ON s.id=t.assigner_id WHERE t.id=?`).all(taskId);
  if (task) task.custom = JSON.parse(task.custom || '{}');
  await emitTaskUpdate(deptId, task);
  emitDept(deptId, 'live:update', { department_id: deptId });
  emitDept(deptId, 'notify', { user_id: assigneeId, text: `Incident task: ${taskTitle}` });
  emitDept(deptId, 'incident:update', { department_id: deptId, id: incidentId });
  const row = await db.prepare(`${selectIncident} WHERE i.id=?`).get(incidentId);
  res.status(201).json(row);
});

r.post('/security/incidents/:id/resolve', auth, async (req, res) => {
  const incident = await db.prepare('SELECT * FROM security_incidents WHERE id=?').get(req.params.id);
  if (!incident) return res.status(404).json({ error: 'Incident not found' });
  if (!canAccessDept(req.user, incident.department_id)) return res.status(403).json({ error: 'No access to this incident' });
  if (!await activeSecDept(incident.department_id)) return res.status(404).json({ error: 'Security module is not enabled for this department', code: 'department_module_disabled' });
  if (!canManageDept(req.user, incident.department_id)) return res.status(403).json({ error: 'Only a Security supervisor, head or owner can resolve incidents' });
  if (incident.status !== 'open') return res.status(409).json({ error: 'This incident is already resolved' });
  const note = String((req.body || {}).resolution_note || '').trim();
  if (!note || note.length > 500) return res.status(400).json({ error: 'Enter a resolution note up to 500 characters' });
  const at = now(); let changed;
  await db.transaction(async () => {
    changed = await db.prepare(`UPDATE security_incidents SET status='resolved',resolved_by=?,resolved_at=?,resolution_note=?
      WHERE id=? AND status='open'`).run(req.user.id, at, note, incident.id);
    if (changed.changes === 1) await audit(req.user.id, 'incident_resolve', 'security_incident', incident.id, { note });
  })();
  if (changed.changes !== 1) return res.status(409).json({ error: 'Incident was updated by another reviewer' });
  emitDept(incident.department_id, 'incident:update', { department_id: incident.department_id, id: incident.id });
  res.json(await db.prepare(`${selectIncident} WHERE i.id=?`).get(incident.id));
});

// ---------------- Emergency Panic Broadcast ----------------
const selectPanic = `SELECT p.*, tu.full_name AS triggered_by_name, au.full_name AS acknowledged_by_name, ru.full_name AS resolved_by_name
  FROM panic_alerts p
  JOIN users tu ON tu.id=p.triggered_by
  LEFT JOIN users au ON au.id=p.acknowledged_by
  LEFT JOIN users ru ON ru.id=p.resolved_by`;

r.get('/panic/active', auth, async (req, res) => {
  const sec = await departmentForModule({
    key: 'security',
    requestedDepartmentId: req.query.dept,
    userDepartmentId: req.user.department_id,
    fallbackCode: 'SEC',
  });
  if (!sec || !canAccessDept(req.user, sec.id)) return res.json([]);
  const rows = await db.prepare(`${selectPanic} WHERE p.department_id=? AND p.status IN ('active','acknowledged')
    ORDER BY p.created_at DESC LIMIT 10`).all(sec.id);
  res.json(rows);
});

r.get('/security/panic', auth, async (req, res) => {
  const deptId = await requireSecRead(req, res); if (!deptId) return;
  const rows = await db.prepare(`${selectPanic} WHERE p.department_id=?
    ORDER BY CASE p.status WHEN 'active' THEN 0 WHEN 'acknowledged' THEN 1 ELSE 2 END, p.created_at DESC LIMIT 50`).all(deptId);
  res.json({ department_id: deptId, rows });
});

r.post('/security/panic', auth, async (req, res) => {
  const deptId = await requireSecWrite(req, res); if (!deptId) return;
  const body = req.body || {};
  const location = String(body.location || '').trim();
  const message = String(body.message || '').trim() || 'Emergency assistance requested!';
  if (location.length > 120 || message.length > 500) {
    return res.status(400).json({ error: 'Location (up to 120 chars) and message (up to 500 chars) are too long' });
  }
  const at = now();
  const info = await db.prepare(`INSERT INTO panic_alerts (department_id,triggered_by,location,message,status,created_at)
    VALUES (?,?,?,?,'active',?)`).run(deptId, req.user.id, location || null, message, at);
  await audit(req.user.id, 'panic_trigger', 'panic_alert', info.lastInsertRowid, { location: location || null });
  const alert = await db.prepare(`${selectPanic} WHERE p.id=?`).get(info.lastInsertRowid);
  emitDept(deptId, 'panic:alert', alert);
  emitOrg('panic:alert', alert);
  res.status(201).json(alert);
});

r.post('/security/panic/:id/ack', auth, async (req, res) => {
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
  const alert = await db.prepare('SELECT * FROM panic_alerts WHERE id=?').get(req.params.id);
  if (!alert) return res.status(404).json({ error: 'Panic alert not found' });
  if (!canAccessDept(req.user, alert.department_id)) return res.status(403).json({ error: 'No access to this alert' });
  if (!await activeSecDept(alert.department_id)) return res.status(404).json({ error: 'Security module is not enabled for this department', code: 'department_module_disabled' });
  if (alert.status !== 'active') return res.status(409).json({ error: 'Panic alert is already acknowledged or resolved' });
  const at = now(); let changed;
  await db.transaction(async () => {
    changed = await db.prepare(`UPDATE panic_alerts SET status='acknowledged',acknowledged_by=?,acknowledged_at=?
      WHERE id=? AND status='active'`).run(req.user.id, at, alert.id);
    if (changed.changes === 1) await audit(req.user.id, 'panic_ack', 'panic_alert', alert.id);
  })();
  if (changed.changes !== 1) return res.status(409).json({ error: 'Panic alert was updated by another operator' });
  const updated = await db.prepare(`${selectPanic} WHERE p.id=?`).get(alert.id);
  emitDept(alert.department_id, 'panic:alert', updated);
  emitOrg('panic:alert', updated);
  res.json(updated);
});

r.post('/security/panic/:id/resolve', auth, async (req, res) => {
  const alert = await db.prepare('SELECT * FROM panic_alerts WHERE id=?').get(req.params.id);
  if (!alert) return res.status(404).json({ error: 'Panic alert not found' });
  if (!canAccessDept(req.user, alert.department_id)) return res.status(403).json({ error: 'No access to this alert' });
  if (!await activeSecDept(alert.department_id)) return res.status(404).json({ error: 'Security module is not enabled for this department', code: 'department_module_disabled' });
  if (!canManageDept(req.user, alert.department_id)) return res.status(403).json({ error: 'Only a Security supervisor, head or owner can resolve panic alerts' });
  if (alert.status === 'resolved') return res.status(409).json({ error: 'Panic alert is already resolved' });
  const note = String((req.body || {}).resolution_note || '').trim();
  if (!note || note.length > 500) return res.status(400).json({ error: 'Enter a resolution note up to 500 characters' });
  const at = now(); let changed;
  await db.transaction(async () => {
    changed = await db.prepare(`UPDATE panic_alerts SET status='resolved',resolved_by=?,resolved_at=?,resolution_note=?
      WHERE id=? AND status!='resolved'`).run(req.user.id, at, note, alert.id);
    if (changed.changes === 1) await audit(req.user.id, 'panic_resolve', 'panic_alert', alert.id, { note });
  })();
  if (changed.changes !== 1) return res.status(409).json({ error: 'Panic alert was updated by another reviewer' });
  const updated = await db.prepare(`${selectPanic} WHERE p.id=?`).get(alert.id);
  emitDept(alert.department_id, 'panic:alert', updated);
  emitOrg('panic:alert', updated);
  res.json(updated);
});

// ---------------- Vehicle & Material Gate Log ----------------
const selectGateLog = `SELECT g.*, lu.full_name AS logged_by_name, eu.full_name AS exited_by_name
  FROM gate_logs g JOIN users lu ON lu.id=g.logged_by LEFT JOIN users eu ON eu.id=g.exited_by`;

r.get('/security/gate-logs', auth, async (req, res) => {
  const deptId = await requireSecRead(req, res); if (!deptId) return;
  const rows = await db.prepare(`${selectGateLog} WHERE g.department_id=?
    ORDER BY CASE WHEN g.exited_at IS NULL AND g.direction='in' THEN 0 ELSE 1 END, g.logged_at DESC LIMIT 150`).all(deptId);
  res.json({ department_id: deptId, rows });
});

r.post('/security/gate-logs', auth, async (req, res) => {
  const deptId = await requireSecWrite(req, res); if (!deptId) return;
  const body = req.body || {};
  const entryKind = String(body.entry_kind || '').trim().toLowerCase();
  const direction = String(body.direction || 'in').trim().toLowerCase();
  const vehicleNo = String(body.vehicle_no || '').trim();
  const driverName = String(body.driver_name || '').trim();
  const materialDesc = String(body.material_desc || '').trim();
  const gatePassRef = String(body.gate_pass_ref || '').trim();
  const purpose = String(body.purpose || '').trim();
  const note = String(body.note || '').trim();
  if (!['vehicle', 'material'].includes(entryKind) || !['in', 'out'].includes(direction) || !purpose || purpose.length > 500) {
    return res.status(400).json({ error: 'Choose vehicle or material, direction (in/out), and purpose (up to 500 chars)' });
  }
  if (entryKind === 'vehicle' && !vehicleNo) return res.status(400).json({ error: 'Vehicle number is required' });
  if (entryKind === 'material' && !materialDesc) return res.status(400).json({ error: 'Material description is required' });
  if (vehicleNo.length > 40 || driverName.length > 120 || materialDesc.length > 300 || gatePassRef.length > 40 || note.length > 500) {
    return res.status(400).json({ error: 'A gate log field exceeds its maximum length' });
  }
  const at = now();
  const info = await db.prepare(`INSERT INTO gate_logs
    (department_id,entry_kind,direction,vehicle_no,driver_name,material_desc,gate_pass_ref,purpose,logged_by,logged_at,note)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(deptId, entryKind, direction, vehicleNo || null, driverName || null, materialDesc || null, gatePassRef || null, purpose, req.user.id, at, note || null);
  await audit(req.user.id, 'gate_log_create', 'gate_log', info.lastInsertRowid, { entry_kind: entryKind, direction });
  const row = await db.prepare(`${selectGateLog} WHERE g.id=?`).get(info.lastInsertRowid);
  emitDept(deptId, 'gate:update', { department_id: deptId, id: row.id });
  res.status(201).json(row);
});

r.post('/security/gate-logs/:id/exit', auth, async (req, res) => {
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
  const log = await db.prepare('SELECT * FROM gate_logs WHERE id=?').get(req.params.id);
  if (!log) return res.status(404).json({ error: 'Gate log entry not found' });
  if (!canAccessDept(req.user, log.department_id)) return res.status(403).json({ error: 'No access to this gate log' });
  if (!await activeSecDept(log.department_id)) return res.status(404).json({ error: 'Security module is not enabled for this department', code: 'department_module_disabled' });
  if (log.exited_at) return res.status(409).json({ error: 'Exit is already recorded for this entry' });
  const at = now();
  const changed = await db.prepare('UPDATE gate_logs SET exited_by=?,exited_at=? WHERE id=? AND exited_at IS NULL').run(req.user.id, at, log.id);
  if (changed.changes !== 1) return res.status(409).json({ error: 'Gate log was updated by another operator' });
  await audit(req.user.id, 'gate_log_exit', 'gate_log', log.id);
  const row = await db.prepare(`${selectGateLog} WHERE g.id=?`).get(log.id);
  emitDept(log.department_id, 'gate:update', { department_id: log.department_id, id: row.id });
  res.json(row);
});

// ---------------- Key & Equipment Register ----------------
const selectEquip = `SELECT e.*, tu.full_name AS issued_to_name, iu.full_name AS issued_by_name, ru.full_name AS returned_by_name
  FROM security_equipment_logs e
  JOIN users tu ON tu.id=e.issued_to
  JOIN users iu ON iu.id=e.issued_by
  LEFT JOIN users ru ON ru.id=e.returned_by`;

r.get('/security/equipment', auth, async (req, res) => {
  const deptId = await requireSecRead(req, res); if (!deptId) return;
  const rows = await db.prepare(`${selectEquip} WHERE e.department_id=?
    ORDER BY CASE WHEN e.returned_at IS NULL THEN 0 ELSE 1 END, e.issued_at DESC LIMIT 150`).all(deptId);
  res.json({ department_id: deptId, rows });
});

r.post('/security/equipment', auth, async (req, res) => {
  const deptId = await requireSecWrite(req, res); if (!deptId) return;
  const body = req.body || {};
  const itemName = String(body.item_name || '').trim();
  const itemCode = String(body.item_code || '').trim();
  const issuedTo = Number(body.issued_to);
  const issueNote = String(body.issue_note || '').trim();
  if (!itemName || itemName.length > 120 || itemCode.length > 60 || issueNote.length > 500 || !validId(issuedTo)) {
    return res.status(400).json({ error: 'Enter an item name and select an active Security employee' });
  }
  const holder = await db.prepare("SELECT id FROM users WHERE id=? AND department_id=? AND active=1 AND role<>'auditor'").get(issuedTo, deptId);
  if (!holder) return res.status(400).json({ error: 'Recipient must be an active non-auditor Security employee' });
  const at = now();
  const info = await db.prepare(`INSERT INTO security_equipment_logs
    (department_id,item_name,item_code,issued_to,issued_by,issued_at,issue_note)
    VALUES (?,?,?,?,?,?,?)`).run(deptId, itemName, itemCode || null, holder.id, req.user.id, at, issueNote || null);
  await audit(req.user.id, 'equipment_issue', 'security_equipment', info.lastInsertRowid, { item_name: itemName, issued_to: holder.id });
  const row = await db.prepare(`${selectEquip} WHERE e.id=?`).get(info.lastInsertRowid);
  emitDept(deptId, 'equipment:update', { department_id: deptId, id: row.id });
  res.status(201).json(row);
});

r.post('/security/equipment/:id/return', auth, async (req, res) => {
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
  const item = await db.prepare('SELECT * FROM security_equipment_logs WHERE id=?').get(req.params.id);
  if (!item) return res.status(404).json({ error: 'Equipment issue record not found' });
  if (!canAccessDept(req.user, item.department_id)) return res.status(403).json({ error: 'No access to this register' });
  if (!await activeSecDept(item.department_id)) return res.status(404).json({ error: 'Security module is not enabled for this department', code: 'department_module_disabled' });
  if (item.returned_at) return res.status(409).json({ error: 'Item has already been returned' });
  const returnNote = String((req.body || {}).return_note || '').trim();
  if (returnNote.length > 500) return res.status(400).json({ error: 'Return note must be 500 characters or fewer' });
  const at = now();
  const changed = await db.prepare('UPDATE security_equipment_logs SET returned_by=?,returned_at=?,return_note=? WHERE id=? AND returned_at IS NULL')
    .run(req.user.id, at, returnNote || null, item.id);
  if (changed.changes !== 1) return res.status(409).json({ error: 'Record was updated by another operator' });
  await audit(req.user.id, 'equipment_return', 'security_equipment', item.id, { note: returnNote || null });
  const row = await db.prepare(`${selectEquip} WHERE e.id=?`).get(item.id);
  emitDept(item.department_id, 'equipment:update', { department_id: item.department_id, id: row.id });
  res.json(row);
});

module.exports = r;
