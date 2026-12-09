const { asyncRouter, db, now, audit, dialect, auth, canAccessDept, canManageDept, canConfigureDept, loadDefs, validate, slugKey, fieldCanView, fieldCanEdit, validateFormulaDefinitions, optionList, conditionsMatch, writeSchemaSnapshot, restoreSnapshot, emitDept, createTask, PRESETS, FIELD_TYPES, ROLES, httpErr, objectValue, arrayValue, normalizeOptions, normalizeRoles, normalizeField, exportField, normalizeConfiguration, fieldParams, insertFieldDefinition, rawData, visibleData, searchText, recordTitle, recordStatus, canConfigure, getField, getRecordType, assertFieldWritable, assertUniqueValues, assertLookups, syncRecordLinks, convertValue, valuesForField, typeChangePreview, writeConvertedValues, parseRecordPayload, updateFts, parseJsonObject, registerPermissions, canWriteRegister, publicRecord, searchTokens, recordOrder, writeRecordV2, RULE_TRIGGERS, RULE_OPERATORS, validateRuleCondition, normalizeRule, ruleActor, ruleTitle, runRule, runRecordRules, runDateRule, runDueRules } = require('./shared');
const r = asyncRouter();

r.get('/rules', auth, async (req, res) => {
  const departmentId = Number(req.query.dept || req.user.department_id);
  if (!canConfigure(req.user, departmentId)) return res.status(403).json({ error: 'Only a department configurator can view rules' });
  const rows = await db.prepare('SELECT * FROM rules WHERE department_id=? ORDER BY id DESC').all(departmentId);
  res.json(rows.map((rule) => ({
    ...rule, conditions: parseJsonObject(rule.conditions), actions: arrayValue(rule.actions, 'rule actions'),
    active: Boolean(rule.active),
  })));
});

r.post('/rules', auth, async (req, res) => {
  const body = req.body || {};
  const rt = await getRecordType(body.record_type_id);
  if (!canConfigure(req.user, rt.department_id)) return res.status(403).json({ error: 'Only a department configurator can add rules' });
  const definitions = await loadDefs({ recordTypeId: rt.id });
  const rule = normalizeRule(body, definitions, req.user);
  const duplicate = await db.prepare('SELECT id FROM rules WHERE record_type_id=? AND LOWER(name)=LOWER(?)')
    .get(rt.id, rule.name);
  if (duplicate) return res.status(409).json({ error: 'A rule with this name already exists' });
  const info = await db.prepare(`INSERT INTO rules (department_id,record_type_id,name,trigger,conditions,actions,active,created_by,updated_at)
    VALUES (?,?,?,?,?,?,1,?,?)`).run(
    rt.department_id, rt.id, rule.name, rule.trigger, JSON.stringify(rule.conditions), JSON.stringify(rule.actions), req.user.id, now(),
  );
  await audit(req.user.id, 'create', 'rule', info.lastInsertRowid, { name: rule.name, trigger: rule.trigger });
  await writeSchemaSnapshot(rt.department_id, 'rules', req.user.id, rt.id, `Created rule ${rule.name}`);
  emitDept(rt.department_id, 'config:update', { scope: 'rules', rule_id: info.lastInsertRowid });
  res.status(201).json({ id: info.lastInsertRowid, ...rule });
});

r.put('/rules/:id', auth, async (req, res) => {
  const existing = await db.prepare('SELECT * FROM rules WHERE id=?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Rule not found' });
  if (!canConfigure(req.user, existing.department_id)) return res.status(403).json({ error: 'Not allowed' });
  const rt = await getRecordType(existing.record_type_id);
  const definitions = await loadDefs({ recordTypeId: rt.id });
  const body = req.body || {};
  const rule = normalizeRule({
    name: body.name === undefined ? existing.name : body.name,
    trigger: body.trigger === undefined ? existing.trigger : body.trigger,
    conditions: body.conditions === undefined ? existing.conditions : body.conditions,
    actions: body.actions === undefined ? existing.actions : body.actions,
  }, definitions, req.user);
  const active = body.active === undefined ? Boolean(existing.active) : body.active === true;
  await db.prepare('UPDATE rules SET name=?,trigger=?,conditions=?,actions=?,active=?,updated_at=? WHERE id=?')
    .run(rule.name, rule.trigger, JSON.stringify(rule.conditions), JSON.stringify(rule.actions), active ? 1 : 0, now(), existing.id);
  await audit(req.user.id, 'update', 'rule', existing.id, { name: rule.name, active });
  await writeSchemaSnapshot(existing.department_id, 'rules', req.user.id, rt.id, `Updated rule ${rule.name}`);
  emitDept(existing.department_id, 'config:update', { scope: 'rules', rule_id: existing.id });
  res.json({ id: existing.id, ...rule, active });
});

r.delete('/rules/:id', auth, async (req, res) => {
  const rule = await db.prepare('SELECT * FROM rules WHERE id=?').get(req.params.id);
  if (!rule) return res.status(404).json({ error: 'Rule not found' });
  if (!canConfigure(req.user, rule.department_id)) return res.status(403).json({ error: 'Not allowed' });
  await db.prepare('UPDATE rules SET active=0,updated_at=? WHERE id=?').run(now(), rule.id);
  await audit(req.user.id, 'archive', 'rule', rule.id, { name: rule.name });
  await writeSchemaSnapshot(rule.department_id, 'rules', req.user.id, rule.record_type_id, `Disabled rule ${rule.name}`);
  res.json({ ok: true, active: false });
});

r.post('/rules/:id/run', auth, async (req, res) => {
  const rule = await db.prepare('SELECT * FROM rules WHERE id=? AND active=1').get(req.params.id);
  if (!rule) return res.status(404).json({ error: 'Active rule not found' });
  if (!canConfigure(req.user, rule.department_id)) return res.status(403).json({ error: 'Not allowed' });
  if (!['date_passed', 'status_for', 'date_within'].includes(rule.trigger)) return res.status(400).json({ error: 'This rule is not scheduled' });
  const result = await runDateRule(rule);
  await audit(req.user.id, 'run', 'rule', rule.id, result);
  res.json({ ok: true, ...result });
});

r.get('/schema-versions', auth, async (req, res) => {
  const departmentId = Number(req.query.dept || req.user.department_id);
  if (!canAccessDept(req.user, departmentId)) return res.status(403).json({ error: 'No access' });
  if (!canConfigure(req.user, departmentId)) return res.status(403).json({ error: 'Only a department configurator can view configuration history' });
  const rows = await db.prepare(`SELECT id,scope,record_type_id,changed_by,created_at,note FROM schema_versions
    WHERE department_id=? ORDER BY id DESC LIMIT 200`).all(departmentId);
  res.json(rows);
});

r.post('/schema-versions/:id/restore', auth, async (req, res) => {
  const version = await db.prepare('SELECT * FROM schema_versions WHERE id=?').get(req.params.id);
  if (!version) return res.status(404).json({ error: 'Configuration version not found' });
  if (!canConfigure(req.user, version.department_id)) return res.status(403).json({ error: 'Not allowed' });
  let snapshot;
  try { snapshot = JSON.parse(version.snapshot); }
  catch { throw httpErr(500, 'Stored configuration snapshot is invalid'); }
  if (!snapshot || !Array.isArray(snapshot.fields) || !Array.isArray(snapshot.record_types) || !Array.isArray(snapshot.trades)) {
    throw httpErr(500, 'Stored configuration snapshot is incomplete');
  }
  await db.transaction(async () => {
    await writeSchemaSnapshot(version.department_id, version.scope, req.user.id, version.record_type_id, `Before restoring version ${version.id}`);
    await restoreSnapshot(db, snapshot, version.department_id, req.user.id);
    await audit(req.user.id, 'restore', 'schema_version', version.id, { scope: version.scope, record_type_id: version.record_type_id });
  })();
  emitDept(version.department_id, 'config:update', { scope: 'all', restored_version: version.id });
  res.json({ ok: true, restored_version: version.id });
});

r.get('/saved-views', auth, async (req, res) => {
  const recordTypeId = Number(req.query.record_type);
  const rt = await getRecordType(recordTypeId);
  if (!canAccessDept(req.user, rt.department_id)) return res.status(403).json({ error: 'No access' });
  const rows = await db.prepare(`SELECT * FROM saved_views WHERE department_id=? AND record_type_id=?
    AND (owner_id IS NULL OR owner_id=?) ORDER BY owner_id,name`).all(rt.department_id, rt.id, req.user.id);
  res.json(rows.map((row) => ({ ...row, shared: row.owner_id === null, config: parseJsonObject(row.config) })));
});

function normalizeSavedView(user, config, definitions) {
  const value = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  const allowed = new Set(['id', 'title', 'status', 'created_at', 'updated_at', ...definitions.filter((field) => fieldCanView(user, field)).map((field) => field.key)]);
  const columns = Array.isArray(value.columns) ? [...new Set(value.columns.map(String))] : [];
  const filters = value.filters && typeof value.filters === 'object' && !Array.isArray(value.filters) ? value.filters : {};
  if (columns.length > 50 || columns.some((key) => !allowed.has(key))) throw httpErr(400, 'View columns contain an unsupported or hidden field');
  if (Object.keys(filters).some((key) => !allowed.has(key))) throw httpErr(400, 'View filters contain an unsupported or hidden field');
  const sort = String(value.sort || 'id');
  if (!allowed.has(sort)) throw httpErr(400, 'View sort field is unsupported or hidden');
  const search = String(value.search || '').trim();
  if (search.length > 200) throw httpErr(400, 'View search text is too long');
  return { columns, filters, sort, direction: String(value.direction).toLowerCase() === 'asc' ? 'asc' : 'desc', search };
}

r.post('/saved-views', auth, async (req, res) => {
  const body = req.body || {};
  const rt = await getRecordType(body.record_type_id);
  if (!canAccessDept(req.user, rt.department_id)) return res.status(403).json({ error: 'No access' });
  const name = String(body.name || '').trim();
  if (!name || name.length > 80) return res.status(400).json({ error: 'View name must be 1 to 80 characters' });
  const shared = body.shared === true;
  if (shared && !canConfigure(req.user, rt.department_id)) return res.status(403).json({ error: 'Only a department configurator can share views' });
  const definitions = await loadDefs({ recordTypeId: rt.id });
  const config = normalizeSavedView(req.user, body.config, definitions);
  const ownerId = shared ? null : req.user.id;
  const duplicateQuery = ownerId === null
    ? 'SELECT id FROM saved_views WHERE department_id=? AND record_type_id=? AND owner_id IS NULL AND LOWER(name)=LOWER(?)'
    : 'SELECT id FROM saved_views WHERE department_id=? AND record_type_id=? AND owner_id=? AND LOWER(name)=LOWER(?)';
  const duplicate = ownerId === null
    ? await db.prepare(duplicateQuery).get(rt.department_id, rt.id, name)
    : await db.prepare(duplicateQuery).get(rt.department_id, rt.id, ownerId, name);
  if (duplicate) return res.status(409).json({ error: 'A view with this name already exists' });
  const stamp = now();
  const info = await db.prepare(`INSERT INTO saved_views (department_id,record_type_id,owner_id,name,config,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?)`).run(rt.department_id, rt.id, ownerId, name, JSON.stringify(config), stamp, stamp);
  await audit(req.user.id, 'create', 'saved_view', info.lastInsertRowid, { name, shared });
  res.status(201).json({ id: info.lastInsertRowid, name, shared, config });
});

r.put('/saved-views/:id', auth, async (req, res) => {
  const view = await db.prepare('SELECT * FROM saved_views WHERE id=?').get(req.params.id);
  if (!view) return res.status(404).json({ error: 'Saved view not found' });
  if (!canAccessDept(req.user, view.department_id)
    || (view.owner_id === null ? !canConfigure(req.user, view.department_id) : Number(view.owner_id) !== Number(req.user.id) && !canConfigure(req.user, view.department_id))) {
    return res.status(403).json({ error: 'Not allowed' });
  }
  const body = req.body || {};
  const name = body.name === undefined ? view.name : String(body.name || '').trim();
  if (!name || name.length > 80) return res.status(400).json({ error: 'View name must be 1 to 80 characters' });
  const definitions = await loadDefs({ recordTypeId: view.record_type_id });
  const config = body.config === undefined ? parseJsonObject(view.config) : normalizeSavedView(req.user, body.config, definitions);
  await db.prepare('UPDATE saved_views SET name=?,config=?,updated_at=? WHERE id=?')
    .run(name, JSON.stringify(config), now(), view.id);
  await audit(req.user.id, 'update', 'saved_view', view.id, { name });
  res.json({ id: view.id, name, config, shared: view.owner_id === null });
});

r.delete('/saved-views/:id', auth, async (req, res) => {
  const view = await db.prepare('SELECT * FROM saved_views WHERE id=?').get(req.params.id);
  if (!view) return res.status(404).json({ error: 'Saved view not found' });
  if (!canAccessDept(req.user, view.department_id)
    || (view.owner_id === null ? !canConfigure(req.user, view.department_id) : Number(view.owner_id) !== Number(req.user.id) && !canConfigure(req.user, view.department_id))) {
    return res.status(403).json({ error: 'Not allowed' });
  }
  await db.prepare('DELETE FROM saved_views WHERE id=?').run(view.id);
  await audit(req.user.id, 'delete', 'saved_view', view.id, { name: view.name });
  res.json({ ok: true });
});

module.exports = r;
