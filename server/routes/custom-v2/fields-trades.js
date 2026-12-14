const { asyncRouter, db, now, audit, dialect, auth, canAccessDept, canManageDept, canConfigureDept, loadDefs, validate, slugKey, fieldCanView, fieldCanEdit, validateFormulaDefinitions, optionList, conditionsMatch, writeSchemaSnapshot, restoreSnapshot, emitDept, createTask, PRESETS, FIELD_TYPES, ROLES, httpErr, objectValue, arrayValue, normalizeOptions, normalizeRoles, normalizeField, exportField, normalizeConfiguration, fieldParams, insertFieldDefinition, rawData, visibleData, searchText, recordTitle, recordStatus, canConfigure, getField, getRecordType, assertFieldWritable, assertUniqueValues, assertLookups, syncRecordLinks, convertValue, valuesForField, typeChangePreview, writeConvertedValues, parseRecordPayload, updateFts, recordChanges, parseJsonObject, registerPermissions, canWriteRegister, publicRecord, searchTokens, recordOrder, writeRecordV2, RULE_TRIGGERS, RULE_OPERATORS, validateRuleCondition, normalizeRule, ruleActor, ruleTitle, runRule, runRecordRules, runDateRule, runDueRules } = require('./shared');
const { attachFieldFiles } = require('../../custom-field-file-records');
const r = asyncRouter();

r.get('/fields', auth, async (req, res) => {
  const dept = Number(req.query.dept || req.user.department_id);
  if (!canAccessDept(req.user, dept)) return res.status(403).json({ error: 'No access' });
  const scope = String(req.query.scope || 'task');
  if (!['task', 'record', 'employee'].includes(scope)) return res.status(400).json({ error: 'Unknown field scope' });
  const recordTypeId = req.query.record_type ? Number(req.query.record_type) : null;
  if (scope === 'record' && recordTypeId) {
    const recordType = await getRecordType(recordTypeId);
    if (Number(recordType.department_id) !== dept) return res.status(404).json({ error: 'Register not found' });
  }
  const defs = await loadDefs({
    deptId: dept, scope, recordTypeId,
    includeArchived: req.query.include_archived === '1' && canConfigure(req.user, dept),
  });
  res.json(defs.filter((definition) => fieldCanView(req.user, definition)));
});

r.post('/fields', auth, async (req, res) => {
  const body = req.body || {};
  const dept = Number(body.department_id || req.user.department_id);
  if (!canConfigure(req.user, dept)) return res.status(403).json({ error: 'Only a department configurator can add fields' });
  const scope = String(body.scope || '');
  if (!['task', 'record', 'employee'].includes(scope)) return res.status(400).json({ error: 'scope must be task, record or employee' });
  let recordType = null;
  if (scope === 'record') {
    recordType = await db.prepare('SELECT * FROM record_types WHERE id=? AND department_id=? AND active=1').get(body.record_type_id, dept);
    if (!recordType) return res.status(400).json({ error: 'record_type_id is invalid for this department' });
    await getRecordType(recordType.id);
  }
  const field = normalizeField(body);
  const key = slugKey(body.key || field.label);
  const duplicate = await db.prepare(`SELECT id FROM field_defs WHERE department_id=? AND scope=? AND key=?
    AND COALESCE(record_type_id,0)=?`).get(dept, scope, key, recordType ? recordType.id : 0);
  if (duplicate) return res.status(409).json({ error: 'A field with this key already exists' });
  const definitions = await loadDefs({ deptId: dept, scope, recordTypeId: recordType && recordType.id });
  try { validateFormulaDefinitions([...definitions, { key, type: field.type, formula: field.formula }]); }
  catch (error) { return res.status(400).json({ error: error.message }); }

  const info = await insertFieldDefinition(dept, scope, recordType ? recordType.id : null, key, field, req.user.id);
  await audit(req.user.id, 'create', 'field_def', info.lastInsertRowid, { key, scope });
  await writeSchemaSnapshot(dept, scope, req.user.id, recordType && recordType.id, `Added field ${key}`);
  emitDept(dept, 'config:update', { scope, field_id: info.lastInsertRowid });
  res.status(201).json({ id: info.lastInsertRowid, key });
});

r.put('/fields/:id', auth, async (req, res) => {
  const existing = await getField(req.params.id);
  if (!canConfigure(req.user, existing.department_id)) return res.status(403).json({ error: 'Not allowed' });
  const field = normalizeField(req.body || {}, {
    ...existing,
    options: existing.options ? JSON.parse(existing.options) : null,
    config: existing.config, rules: existing.rules, lookup: existing.lookup,
    visible_when: existing.visible_when, required_when: existing.required_when,
    view_roles: existing.view_roles, edit_roles: existing.edit_roles,
  });
  if (field.type !== existing.type) return res.status(409).json({ error: 'Use the type-change preview and apply endpoints to change a field type' });
  const defs = await loadDefs({
    deptId: existing.department_id, scope: existing.scope,
    recordTypeId: existing.scope === 'record' ? existing.record_type_id : null,
  });
  try { validateFormulaDefinitions(defs.map((definition) => definition.id === existing.id
    ? { ...definition, type: field.type, formula: field.formula } : definition)); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  await db.prepare(`UPDATE field_defs SET type=?,label=?,options=?,required=?,sort=?,config=?,default_value=?,help_text=?,
    placeholder=?,section=?,visible_when=?,required_when=?,rules=?,formula=?,lookup=?,view_roles=?,edit_roles=?,
    updated_by=?,version=version+1,label_ur=?,help_text_ur=?,clear_when_hidden=? WHERE id=?`).run(
    ...fieldParams(field).slice(0, 17), req.user.id, ...fieldParams(field).slice(17), existing.id,
  );
  await audit(req.user.id, 'update', 'field_def', existing.id, { key: existing.key, version: Number(existing.version) + 1 });
  await writeSchemaSnapshot(existing.department_id, existing.scope, req.user.id, existing.record_type_id, `Updated field ${existing.key}`);
  emitDept(existing.department_id, 'config:update', { scope: existing.scope, field_id: existing.id });
  res.json({ id: existing.id, key: existing.key, version: Number(existing.version) + 1 });
});

r.post('/fields/reorder', auth, async (req, res) => {
  const body = req.body || {};
  const ids = Array.isArray(body.ids) ? body.ids.map(Number) : [];
  if (!ids.length || ids.some((id) => !Number.isSafeInteger(id) || id < 1) || new Set(ids).size !== ids.length) {
    return res.status(400).json({ error: 'ids must be a non-empty list of unique field IDs' });
  }
  const rows = await db.prepare(`SELECT * FROM field_defs WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids);
  if (rows.length !== ids.length) return res.status(404).json({ error: 'One or more fields were not found' });
  const first = rows[0];
  if (!canConfigure(req.user, first.department_id)) return res.status(403).json({ error: 'Not allowed' });
  if (rows.some((field) => field.department_id !== first.department_id || field.scope !== first.scope || field.record_type_id !== first.record_type_id)) {
    return res.status(400).json({ error: 'Fields must belong to the same department and scope' });
  }
  if (first.scope === 'record' && first.record_type_id) await getRecordType(first.record_type_id);
  await db.transaction(async () => {
    for (const [index, id] of ids.entries()) {
      await db.prepare('UPDATE field_defs SET sort=?,updated_by=?,version=version+1 WHERE id=?').run(index, req.user.id, id);
    }
    await audit(req.user.id, 'reorder', 'field_defs', first.department_id, { ids });
    await writeSchemaSnapshot(first.department_id, first.scope, req.user.id, first.record_type_id, 'Reordered fields');
  })();
  res.json({ ok: true });
});

async function fieldArchive(req, res, archived) {
  const field = await getField(req.params.id);
  if (!canConfigure(req.user, field.department_id)) return res.status(403).json({ error: 'Not allowed' });
  const stamp = archived ? now() : null;
  await db.prepare('UPDATE field_defs SET archived=?,archived_at=?,updated_by=?,version=version+1 WHERE id=?')
    .run(archived ? 1 : 0, stamp, req.user.id, field.id);
  await audit(req.user.id, archived ? 'archive' : 'restore', 'field_def', field.id, { key: field.key });
  await writeSchemaSnapshot(field.department_id, field.scope, req.user.id, field.record_type_id, `${archived ? 'Archived' : 'Restored'} field ${field.key}`);
  emitDept(field.department_id, 'config:update', { scope: field.scope, field_id: field.id });
  res.json({ ok: true, archived });
}
r.post('/fields/:id/archive', auth, async (req, res) => fieldArchive(req, res, true));
r.post('/fields/:id/restore', auth, async (req, res) => fieldArchive(req, res, false));
r.delete('/fields/:id', auth, async (req, res) => fieldArchive(req, res, true));

r.get('/fields/:id/usage', auth, async (req, res) => {
  const field = await getField(req.params.id);
  if (!canAccessDept(req.user, field.department_id)) return res.status(403).json({ error: 'No access' });
  const rows = await valuesForField(field);
  res.json({ field_id: field.id, count: rows.length });
});

r.post('/fields/:id/type-change/preview', auth, async (req, res) => {
  const field = await getField(req.params.id);
  if (!canConfigure(req.user, field.department_id)) return res.status(403).json({ error: 'Not allowed' });
  res.json(await typeChangePreview(field, String((req.body || {}).type || '')));
});

r.post('/fields/:id/type-change/apply', auth, async (req, res) => {
  const field = await getField(req.params.id);
  if (!canConfigure(req.user, field.department_id)) return res.status(403).json({ error: 'Not allowed' });
  const targetType = String((req.body || {}).type || '');
  if (!FIELD_TYPES.has(targetType) || targetType === field.type) return res.status(400).json({ error: 'Choose a different supported field type' });
  const preview = await typeChangePreview(field, targetType);
  if (preview.failures.length || preview.convertible !== preview.total) {
    return res.status(409).json({ error: 'Some saved values cannot be converted; no values were changed', ...preview });
  }
  if ((req.body || {}).confirm !== true) return res.status(400).json({ error: 'confirm=true is required after reviewing the conversion preview', ...preview });
  const timestamp = now();
  await db.transaction(async () => {
    await writeConvertedValues(field, targetType, timestamp, req.user.id);
    await db.prepare('UPDATE field_defs SET type=?,updated_by=?,version=version+1 WHERE id=?').run(targetType, req.user.id, field.id);
    await audit(req.user.id, 'type_change', 'field_def', field.id, { key: field.key, from: field.type, to: targetType, converted: preview.total });
    await writeSchemaSnapshot(field.department_id, field.scope, req.user.id, field.record_type_id, `Changed ${field.key} from ${field.type} to ${targetType}`);
  })();
  emitDept(field.department_id, 'config:update', { scope: field.scope, field_id: field.id });
  res.json({ ok: true, ...preview });
});

r.get('/users/:id/custom', auth, async (req, res) => {
  const user = await db.prepare('SELECT id,department_id,custom FROM users WHERE id=? AND active=1').get(req.params.id);
  if (!user) return res.status(404).json({ error: 'Employee not found' });
  if (!canAccessDept(req.user, user.department_id)) return res.status(403).json({ error: 'No access' });
  const defs = await loadDefs({ deptId: user.department_id, scope: 'employee' });
  res.json({ data: visibleData(req.user, defs, rawData(user, 'custom')) });
});

r.put('/users/:id/custom', auth, async (req, res) => {
  const target = await db.prepare('SELECT id,department_id,custom FROM users WHERE id=? AND active=1').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'Employee not found' });
  if (!canConfigure(req.user, target.department_id)) return res.status(403).json({ error: 'Only a department configurator can edit employee fields' });
  const defs = await loadDefs({ deptId: target.department_id, scope: 'employee' });
  const previous = rawData(target, 'custom');
  const result = validate(defs, (req.body || {}).data, { previous, role: req.user.role, userId: req.user.id });
  if (!result.ok) return res.status(400).json({ error: result.errors.join('; ') });
  await assertLookups(defs, result.data, target.department_id);
  await assertUniqueValues(defs, result.data, target.department_id, null, target.id);
  await db.transaction(async () => {
    await db.prepare('UPDATE users SET custom=? WHERE id=?').run(JSON.stringify(result.data), target.id);
    await attachFieldFiles({
      scope: 'employee', departmentId: target.department_id, entityId: target.id,
      data: result.data, definitions: defs, userId: req.user.id,
    });
    await audit(req.user.id, 'update', 'employee_custom', target.id, { changed: recordChanges(previous, result.data) });
  })();
  res.json({ data: visibleData(req.user, defs, result.data) });
});

r.put('/trades/:id', auth, async (req, res) => {
  const trade = await db.prepare('SELECT * FROM trades WHERE id=? AND active=1').get(req.params.id);
  if (!trade) return res.status(404).json({ error: 'Trade not found' });
  if (!canConfigure(req.user, trade.department_id)) return res.status(403).json({ error: 'Not allowed' });
  const body = req.body || {};
  const name = body.name === undefined ? trade.name : String(body.name).trim();
  if (!name || name.length > 100) return res.status(400).json({ error: 'Trade name must be 1 to 100 characters' });
  const description = body.description === undefined ? trade.description : String(body.description || '').trim().slice(0, 1000) || null;
  const color = body.color === undefined ? trade.color : String(body.color || '').trim();
  if (color && !/^#[0-9a-f]{6}$/i.test(color)) return res.status(400).json({ error: 'Trade color must be a six-digit hex value' });
  try {
    await db.prepare('UPDATE trades SET name=?,description=?,color=? WHERE id=?')
      .run(name, description, color || null, trade.id);
  } catch (error) {
    if (/UNIQUE|duplicate key/i.test(String(error.message))) return res.status(409).json({ error: 'Trade name already exists in this department' });
    throw error;
  }
  await audit(req.user.id, 'update', 'trade', trade.id, { name, description, color });
  await writeSchemaSnapshot(trade.department_id, 'trades', req.user.id, null, `Updated trade ${name}`);
  emitDept(trade.department_id, 'config:update', { scope: 'trades', trade_id: trade.id });
  res.json({ id: trade.id, name, description, color: color || null });
});

r.post('/trades', auth, async (req, res) => {
  const departmentId = Number((req.body || {}).department_id || req.user.department_id);
  if (!canConfigure(req.user, departmentId)) return res.status(403).json({ error: 'Only a department configurator can add trades' });
  const name = String((req.body || {}).name || '').trim();
  if (!name || name.length > 100) return res.status(400).json({ error: 'Trade name must be 1 to 100 characters' });
  const color = String((req.body || {}).color || '').trim();
  if (color && !/^#[0-9a-f]{6}$/i.test(color)) return res.status(400).json({ error: 'Trade color must be a six-digit hex value' });
  try {
    const info = await db.prepare('INSERT INTO trades (department_id,name,description,color) VALUES (?,?,?,?)')
      .run(departmentId, name, String(req.body.description || '').trim().slice(0, 1000) || null, color || null);
    await audit(req.user.id, 'create', 'trade', info.lastInsertRowid, { name, department_id: departmentId });
    await writeSchemaSnapshot(departmentId, 'trades', req.user.id, null, `Added trade ${name}`);
    emitDept(departmentId, 'config:update', { scope: 'trades', trade_id: info.lastInsertRowid });
    res.status(201).json({ id: info.lastInsertRowid, name });
  } catch (error) {
    if (/UNIQUE|duplicate key/i.test(String(error.message))) return res.status(409).json({ error: 'Trade already exists' });
    throw error;
  }
});

r.delete('/trades/:id', auth, async (req, res) => {
  const trade = await db.prepare('SELECT * FROM trades WHERE id=? AND active=1').get(req.params.id);
  if (!trade) return res.status(404).json({ error: 'Trade not found' });
  if (!canConfigure(req.user, trade.department_id)) return res.status(403).json({ error: 'Not allowed' });
  await db.prepare('UPDATE trades SET active=0 WHERE id=?').run(trade.id);
  await audit(req.user.id, 'archive', 'trade', trade.id, { name: trade.name });
  await writeSchemaSnapshot(trade.department_id, 'trades', req.user.id, null, `Archived trade ${trade.name}`);
  emitDept(trade.department_id, 'config:update', { scope: 'trades', trade_id: trade.id });
  res.json({ ok: true, archived: true });
});

r.put('/users/:id/trades', auth, async (req, res) => {
  const target = await db.prepare('SELECT id,department_id,trade_id FROM users WHERE id=? AND active=1').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'Employee not found' });
  if (!canConfigure(req.user, target.department_id)) return res.status(403).json({ error: 'Not allowed' });
  const entries = Array.isArray((req.body || {}).trades) ? req.body.trades : [];
  if (entries.length > 20) return res.status(400).json({ error: 'An employee can have at most 20 trades' });
  const seen = new Set(); let primary = null;
  for (const entry of entries) {
    const id = Number(entry.trade_id);
    if (!Number.isSafeInteger(id) || seen.has(id)) return res.status(400).json({ error: 'Trade assignments must have unique valid IDs' });
    seen.add(id);
    const trade = await db.prepare('SELECT id FROM trades WHERE id=? AND department_id=? AND active=1').get(id, target.department_id);
    if (!trade) return res.status(400).json({ error: 'Every trade must be active in the employee department' });
    if (entry.primary === true || entry.primary_flag === true || entry.primary_flag === 1) {
      if (primary !== null) return res.status(400).json({ error: 'Choose only one primary trade' });
      primary = id;
    }
    if (!['apprentice', 'skilled', 'master'].includes(String(entry.level || 'skilled'))) {
      return res.status(400).json({ error: 'Trade level must be apprentice, skilled or master' });
    }
  }
  if (entries.length && primary === null) return res.status(400).json({ error: 'Choose one primary trade' });
  const timestamp = now();
  await db.transaction(async () => {
    await db.prepare('DELETE FROM employee_trades WHERE user_id=?').run(target.id);
    for (const entry of entries) {
      await db.prepare(`INSERT INTO employee_trades (user_id,trade_id,level,primary_flag,created_at)
        VALUES (?,?,?,?,?)`).run(target.id, Number(entry.trade_id), String(entry.level || 'skilled'), entry.primary === true || entry.primary_flag === true || entry.primary_flag === 1 ? 1 : 0, timestamp);
    }
    await db.prepare('UPDATE users SET trade_id=? WHERE id=?').run(primary, target.id);
    await audit(req.user.id, 'update_trades', 'user', target.id, { trade_ids: entries.map((entry) => Number(entry.trade_id)), primary });
  })();
  res.json({ user_id: target.id, primary_trade_id: primary, trades: entries });
});

r.post('/trades/merge', auth, async (req, res) => {
  const sourceId = Number((req.body || {}).source_trade_id);
  const targetId = Number((req.body || {}).target_trade_id);
  if (!Number.isSafeInteger(sourceId) || !Number.isSafeInteger(targetId) || sourceId === targetId) {
    return res.status(400).json({ error: 'Choose two different valid trades' });
  }
  const source = await db.prepare('SELECT * FROM trades WHERE id=? AND active=1').get(sourceId);
  const target = await db.prepare('SELECT * FROM trades WHERE id=? AND active=1').get(targetId);
  if (!source || !target) return res.status(404).json({ error: 'Source or target trade not found' });
  if (source.department_id !== target.department_id) return res.status(400).json({ error: 'Trades must belong to the same department' });
  if (!canConfigure(req.user, source.department_id)) return res.status(403).json({ error: 'Not allowed' });
  const timestamp = now();
  await db.transaction(async () => {
    const assignments = await db.prepare('SELECT * FROM employee_trades WHERE trade_id=?').all(source.id);
    for (const assignment of assignments) {
      const current = await db.prepare('SELECT id FROM employee_trades WHERE user_id=? AND trade_id=?').get(assignment.user_id, target.id);
      if (current) {
        await db.prepare('UPDATE employee_trades SET primary_flag=CASE WHEN primary_flag=1 OR ?=1 THEN 1 ELSE 0 END WHERE id=?')
          .run(assignment.primary_flag, current.id);
        await db.prepare('DELETE FROM employee_trades WHERE id=?').run(assignment.id);
      } else {
        await db.prepare('UPDATE employee_trades SET trade_id=? WHERE id=?').run(target.id, assignment.id);
      }
    }
    await db.prepare('UPDATE users SET trade_id=? WHERE trade_id=?').run(target.id, source.id);
    await db.prepare('UPDATE tasks SET trade_id=?,updated_at=? WHERE trade_id=?').run(target.id, timestamp, source.id);

    const customRows = [
      ...await db.prepare("SELECT id,custom AS data,'user' AS entity FROM users WHERE department_id=? AND active=1").all(source.department_id),
      ...await db.prepare("SELECT id,custom AS data,'task' AS entity FROM tasks WHERE department_id=?").all(source.department_id),
      ...await db.prepare("SELECT id,record_type_id,data,'record' AS entity FROM records WHERE department_id=? AND deleted_at IS NULL").all(source.department_id),
    ];
    const lookupDefs = await db.prepare(`SELECT key,scope,record_type_id FROM field_defs
      WHERE department_id=? AND type='lookup_trade' AND archived=0`).all(source.department_id);
    for (const row of customRows) {
      const relevant = lookupDefs.filter((field) => field.scope === (row.entity === 'user' ? 'employee' : row.entity)
        && (row.entity !== 'record' || field.record_type_id === row.record_type_id));
      if (!relevant.length) continue;
      const data = rawData(row);
      let changed = false;
      for (const field of relevant) {
        if (Number(data[field.key]) === source.id) { data[field.key] = target.id; changed = true; }
      }
      if (!changed) continue;
      if (row.entity === 'record') {
        const type = await getRecordType(row.record_type_id);
        const recordDefs = await loadDefs({ recordTypeId: type.id });
        const title = recordTitle(type, recordDefs, data);
        const status = recordStatus(type, recordDefs, data);
        const text = searchText(data);
        await db.prepare('UPDATE records SET data=?,title=?,status=?,search_text=?,version=version+1,updated_at=? WHERE id=?')
          .run(JSON.stringify(data), title, status, text, timestamp, row.id);
        await db.prepare(`INSERT INTO record_events (record_id,user_id,type,changes,created_at) VALUES (?,?,?,?,?)`)
          .run(row.id, req.user.id, 'trade_merge', JSON.stringify({ from: source.id, to: target.id }), timestamp);
        await updateFts(row.id, title, text);
      } else {
        const table = row.entity === 'user' ? 'users' : 'tasks';
        const column = 'custom';
        await db.prepare(`UPDATE ${table} SET ${column}=?${row.entity === 'task' ? ',updated_at=?' : ''} WHERE id=?`)
          .run(JSON.stringify(data), ...(row.entity === 'task' ? [timestamp, row.id] : [row.id]));
        if (row.entity === 'task') {
          await db.prepare(`INSERT INTO task_events (task_id,user_id,type,note,created_at) VALUES (?,?,?,?,?)`)
            .run(row.id, req.user.id, 'trade_merge', `${source.name} merged into ${target.name}`, timestamp);
        }
      }
    }
    await db.prepare('UPDATE trades SET active=0,merged_into=? WHERE id=?').run(target.id, source.id);
    await audit(req.user.id, 'merge', 'trade', source.id, { target_trade_id: target.id, moved_assignments: assignments.length });
    await writeSchemaSnapshot(source.department_id, 'trades', req.user.id, null, `Merged ${source.name} into ${target.name}`);
  })();
  emitDept(source.department_id, 'config:update', { scope: 'trades', trade_id: target.id });
  res.json({ ok: true, source_trade_id: source.id, target_trade_id: target.id });
});

r.get('/trades/summary', auth, async (req, res) => {
  const departmentId = Number(req.query.dept || req.user.department_id);
  if (!canAccessDept(req.user, departmentId)) return res.status(403).json({ error: 'No access' });
  const trades = await db.prepare('SELECT * FROM trades WHERE department_id=? AND active=1 ORDER BY name').all(departmentId);
  const rows = await Promise.all(trades.map(async (trade) => {
    const employees = await db.prepare(`SELECT COUNT(DISTINCT et.user_id) AS count FROM employee_trades et
      JOIN users u ON u.id=et.user_id AND u.active=1 WHERE et.trade_id=?`).get(trade.id);
    const tasks = await db.prepare(`SELECT COUNT(*) AS assigned,
      COALESCE(SUM(CASE WHEN status='done' THEN 1 ELSE 0 END),0) AS completed,
      COALESCE(SUM(CASE WHEN status!='done' THEN 1 ELSE 0 END),0) AS open,
      COALESCE(SUM(spent_seconds),0) AS worked_seconds
      FROM tasks WHERE department_id=? AND trade_id=?`).get(departmentId, trade.id);
    return { ...trade, employee_count: employees.count, ...tasks };
  }));
  res.json(rows);
});

module.exports = r;
