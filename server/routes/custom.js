// Custom fields + department-defined record types + generic records.
// This is the "no-code" layer: a department head can add fields to tasks, create their own
// register (e.g. "Tradesman Job Card", "Camera", "Extension") and use it immediately.
const asyncRouter = require('../async-router');
const { db, now, audit } = require('../db');
const { auth, canAccessDept, canManageDept, canConfigureDept } = require('../auth');
const { loadDefs, validate, slugKey } = require('../custom');
const { emitDept } = require('../realtime');
const { departmentHasModule } = require('../department-modules');

const r = asyncRouter();
const FIELD_TYPES = ['text', 'textarea', 'number', 'date', 'datetime', 'select', 'checkbox', 'phone', 'url'];
const cameraModuleDisabled = (res) => res.status(404).json({
  error: 'Camera Wall is not enabled for this department',
  code: 'department_module_disabled',
});
async function requireCameraModule(res, recordType) {
  if (recordType.code !== 'camera' || await departmentHasModule(recordType.department_id, 'camera_wall')) return true;
  cameraModuleDisabled(res);
  return false;
}

// ---------- Field definitions ----------
r.get('/fields', auth, async (req, res) => {
  const dept = Number(req.query.dept || req.user.department_id);
  if (!canAccessDept(req.user, dept)) return res.status(403).json({ error: 'No access' });
  const scope = req.query.scope || 'task';
  const recordTypeId = req.query.record_type ? Number(req.query.record_type) : null;
  if (scope === 'record' && recordTypeId) {
    const recordType = await db.prepare('SELECT * FROM record_types WHERE id=? AND department_id=?').get(recordTypeId, dept);
    if (!recordType) return res.status(404).json({ error: 'Record type not found' });
    if (!await requireCameraModule(res, recordType)) return;
  }
  res.json(await loadDefs({ deptId: dept, scope, recordTypeId }));
});

r.post('/fields', auth, async (req, res) => {
  const b = req.body || {};
  const dept = Number(b.department_id || req.user.department_id);
  if (!canConfigureDept(req.user, dept)) return res.status(403).json({ error: 'Only the department head or owner can add fields' });
  if (!['task', 'record', 'employee'].includes(b.scope)) return res.status(400).json({ error: 'scope must be task, record or employee' });
  if (!FIELD_TYPES.includes(b.type)) return res.status(400).json({ error: 'Unknown field type' });
  const label = String(b.label || '').trim();
  if (!label) return res.status(400).json({ error: 'label required' });
  if (label.length > 100) return res.status(400).json({ error: 'Field label must be 100 characters or fewer' });
  let rt = null;
  if (b.scope === 'record') {
    rt = await db.prepare('SELECT * FROM record_types WHERE id=? AND department_id=?').get(b.record_type_id, dept);
    if (!rt) return res.status(400).json({ error: 'record_type_id invalid for this department' });
    if (!await requireCameraModule(res, rt)) return;
  }
  const key = slugKey(b.key || label);
  const dup = await db.prepare('SELECT id FROM field_defs WHERE department_id=? AND scope=? AND key=? AND COALESCE(record_type_id,0)=?').get(dept, b.scope, key, rt ? rt.id : 0);
  if (dup) return res.status(400).json({ error: 'A field with this key already exists' });
  let options = null;
  if (b.type === 'select') {
    const list = (Array.isArray(b.options) ? b.options : String(b.options || '').split(',')).map((s) => String(s).trim()).filter(Boolean);
    if (!list.length) return res.status(400).json({ error: 'Select fields need options' });
    options = JSON.stringify(list);
  }
  const sort = (await db.prepare('SELECT COALESCE(MAX(sort),0)+1 AS n FROM field_defs WHERE department_id=? AND scope=?').get(dept, b.scope)).n;
  const info = await db.prepare('INSERT INTO field_defs (department_id, scope, record_type_id, key, label, type, options, required, sort) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(dept, b.scope, rt ? rt.id : null, key, label, b.type, options, b.required ? 1 : 0, sort);
  await audit(req.user.id, 'create', 'field_def', info.lastInsertRowid, { key, scope: b.scope });
  res.status(201).json({ id: info.lastInsertRowid, key });
});

r.delete('/fields/:id', auth, async (req, res) => {
  const f = await db.prepare('SELECT * FROM field_defs WHERE id=?').get(req.params.id);
  if (!f) return res.status(404).json({ error: 'Not found' });
  if (!canConfigureDept(req.user, f.department_id)) return res.status(403).json({ error: 'Not allowed' });
  if (f.record_type_id) {
    const rt = await db.prepare('SELECT * FROM record_types WHERE id=?').get(f.record_type_id);
    if (rt && !await requireCameraModule(res, rt)) return;
  }
  await db.prepare('DELETE FROM field_defs WHERE id=?').run(f.id); // existing values stay in JSON but are no longer shown
  await audit(req.user.id, 'delete', 'field_def', f.id, { key: f.key });
  res.json({ ok: true });
});

// ---------- Record types ----------
r.get('/record-types', auth, async (req, res) => {
  const dept = Number(req.query.dept || req.user.department_id);
  if (!canAccessDept(req.user, dept)) return res.status(403).json({ error: 'No access' });
  let rows = await db.prepare('SELECT * FROM record_types WHERE department_id=? AND active=1 ORDER BY id').all(dept);
  if (!await departmentHasModule(dept, 'camera_wall')) rows = rows.filter((recordType) => recordType.code !== 'camera');
  res.json(await Promise.all(rows.map(async (rt) => ({ ...rt, fields: await loadDefs({ recordTypeId: rt.id }) }))));
});

r.post('/record-types', auth, async (req, res) => {
  const b = req.body || {};
  const dept = Number(b.department_id || req.user.department_id);
  if (!canConfigureDept(req.user, dept)) return res.status(403).json({ error: 'Only the department head or owner can create record types' });
  if (!b.name) return res.status(400).json({ error: 'name required' });
  const code = slugKey(b.code || b.name);
  if (code === 'camera' && !await departmentHasModule(dept, 'camera_wall')) return cameraModuleDisabled(res);
  try {
    const info = await db.prepare('INSERT INTO record_types (department_id, code, name, icon) VALUES (?,?,?,?)').run(dept, code, b.name, b.icon || '📋');
    await audit(req.user.id, 'create', 'record_type', info.lastInsertRowid, { name: b.name });
    res.status(201).json({ id: info.lastInsertRowid, code });
  } catch { res.status(400).json({ error: 'A record type with this name already exists' }); }
});

r.delete('/record-types/:id', auth, async (req, res) => {
  const rt = await db.prepare('SELECT * FROM record_types WHERE id=?').get(req.params.id);
  if (!rt) return res.status(404).json({ error: 'Not found' });
  if (!canConfigureDept(req.user, rt.department_id)) return res.status(403).json({ error: 'Not allowed' });
  if (!await requireCameraModule(res, rt)) return;
  await db.prepare('UPDATE record_types SET active=0 WHERE id=?').run(rt.id);
  await audit(req.user.id, 'delete', 'record_type', rt.id);
  res.json({ ok: true });
});

// ---------- Records ----------
const parse = (row) => ({ ...row, data: JSON.parse(row.data) });

r.get('/records', auth, async (req, res) => {
  const rt = await db.prepare('SELECT * FROM record_types WHERE id=?').get(req.query.record_type);
  if (!rt) return res.status(404).json({ error: 'Record type not found' });
  if (!canAccessDept(req.user, rt.department_id)) return res.status(403).json({ error: 'No access' });
  if (!await requireCameraModule(res, rt)) return;
  const q = String(req.query.q || '').toLowerCase();
  let rows = (await db.prepare('SELECT * FROM records WHERE record_type_id=? ORDER BY id DESC LIMIT 500').all(rt.id)).map(parse);
  if (q) rows = rows.filter((x) => JSON.stringify(x.data).toLowerCase().includes(q));
  res.json(rows);
});

async function writeRecord(req, res, existing) {
  const rtId = existing ? existing.record_type_id : req.body.record_type_id;
  const rt = await db.prepare('SELECT * FROM record_types WHERE id=? AND active=1').get(rtId);
  if (!rt) return res.status(404).json({ error: 'Record type not found' });
  // Any employee of the department may add / edit records in their own registers; field workers may add only.
  if (!canAccessDept(req.user, rt.department_id) || req.user.role === 'auditor') return res.status(403).json({ error: 'No access' });
  if (!await requireCameraModule(res, rt)) return;
  if (existing && req.user.role === 'field' && !canManageDept(req.user, rt.department_id)) return res.status(403).json({ error: 'Field workers cannot edit records' });
  const v = validate(await loadDefs({ recordTypeId: rt.id }), req.body.data);
  if (!v.ok) return res.status(400).json({ error: v.errors.join('; ') });
  const t = now();
  let id;
  if (existing) {
    await db.prepare('UPDATE records SET data=?, updated_at=? WHERE id=?').run(JSON.stringify(v.data), t, existing.id);
    id = existing.id;
  } else {
    id = (await db.prepare('INSERT INTO records (record_type_id, department_id, data, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?)')
      .run(rt.id, rt.department_id, JSON.stringify(v.data), req.user.id, t, t)).lastInsertRowid;
  }
  await audit(req.user.id, existing ? 'update' : 'create', 'record', id, { type: rt.code });
  emitDept(rt.department_id, 'record:change', { record_type_id: rt.id, id });
  res.status(existing ? 200 : 201).json({ id, data: v.data });
}
r.post('/records', auth, async (req, res) => writeRecord(req, res, null));
r.put('/records/:id', auth, async (req, res) => {
  const ex = await db.prepare('SELECT * FROM records WHERE id=?').get(req.params.id);
  if (!ex) return res.status(404).json({ error: 'Not found' });
  await writeRecord(req, res, ex);
});
r.delete('/records/:id', auth, async (req, res) => {
  const ex = await db.prepare('SELECT * FROM records WHERE id=?').get(req.params.id);
  if (!ex) return res.status(404).json({ error: 'Not found' });
  if (!canManageDept(req.user, ex.department_id)) return res.status(403).json({ error: 'Only a supervisor, head or owner can delete records' });
  const recordType = await db.prepare('SELECT * FROM record_types WHERE id=?').get(ex.record_type_id);
  if (recordType && !await requireCameraModule(res, recordType)) return;
  await db.prepare('DELETE FROM records WHERE id=?').run(ex.id);
  await audit(req.user.id, 'delete', 'record', ex.id);
  emitDept(ex.department_id, 'record:change', { record_type_id: ex.record_type_id, id: ex.id });
  res.json({ ok: true });
});

module.exports = r;
