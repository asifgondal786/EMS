const { asyncRouter, db, now, audit, dialect, auth, canAccessDept, canManageDept, canConfigureDept, loadDefs, validate, slugKey, fieldCanView, fieldCanEdit, validateFormulaDefinitions, optionList, conditionsMatch, writeSchemaSnapshot, restoreSnapshot, emitDept, createTask, PRESETS, FIELD_TYPES, ROLES, httpErr, objectValue, arrayValue, normalizeOptions, normalizeRoles, normalizeField, exportField, normalizeConfiguration, fieldParams, insertFieldDefinition, rawData, visibleData, searchText, recordTitle, recordStatus, canConfigure, getField, getRecordType, assertFieldWritable, assertUniqueValues, assertLookups, syncRecordLinks, convertValue, valuesForField, typeChangePreview, writeConvertedValues, parseRecordPayload, updateFts, recordChanges, parseJsonObject, registerPermissions, canWriteRegister, publicRecord, searchTokens, recordOrder, writeRecordV2, RULE_TRIGGERS, RULE_OPERATORS, validateRuleCondition, normalizeRule, ruleActor, ruleTitle, runRule, runRecordRules, runDateRule, runDueRules } = require('./shared');
const { departmentHasModule } = require('../../department-modules');
const r = asyncRouter();
const cameraModuleDisabled = (res) => res.status(404).json({
  error: 'Camera Wall is not enabled for this department',
  code: 'department_module_disabled',
});

r.get('/record-types', auth, async (req, res) => {
  const dept = Number(req.query.dept || req.user.department_id);
  if (!canAccessDept(req.user, dept)) return res.status(403).json({ error: 'No access' });
  const includeArchived = req.query.include_archived === '1' && canConfigure(req.user, dept);
  let rows = await db.prepare(`SELECT * FROM record_types WHERE department_id=? ${includeArchived ? '' : 'AND active=1 AND COALESCE(archived,0)=0'} ORDER BY id`).all(dept);
  if (!await departmentHasModule(dept, 'camera_wall')) rows = rows.filter((type) => type.code !== 'camera');
  res.json(await Promise.all(rows.map(async (type) => ({
    ...type,
    config: parseJsonObject(type.config),
    approval_chain: parseJsonObject(type.approval_chain, null),
    archived: Boolean(type.archived),
    fields: (await loadDefs({ recordTypeId: type.id, includeArchived })).filter((field) => fieldCanView(req.user, field)),
  }))));
});

r.post('/record-types', auth, async (req, res) => {
  const body = req.body || {};
  const dept = Number(body.department_id || req.user.department_id);
  if (!canConfigure(req.user, dept)) return res.status(403).json({ error: 'Only a department configurator can create registers' });
  const name = String(body.name || '').trim();
  if (!name || name.length > 120) return res.status(400).json({ error: 'Register name must be 1 to 120 characters' });
  const code = slugKey(body.code || name);
  if (code === 'camera' && !await departmentHasModule(dept, 'camera_wall')) return cameraModuleDisabled(res);
  const config = objectValue(body.config, 'config') || {};
  try {
    const info = await db.prepare(`INSERT INTO record_types (department_id,code,name,icon,title_field_key,status_field_key,config,approval_chain)
      VALUES (?,?,?,?,?,?,?,?)`).run(
      dept, code, name, String(body.icon || '📋').slice(0, 20),
      body.title_field_key ? String(body.title_field_key) : null,
      body.status_field_key ? String(body.status_field_key) : null,
      JSON.stringify(config), body.approval_chain ? JSON.stringify(body.approval_chain) : null,
    );
    await audit(req.user.id, 'create', 'record_type', info.lastInsertRowid, { name, code });
    await writeSchemaSnapshot(dept, 'register', req.user.id, info.lastInsertRowid, `Created register ${name}`);
    emitDept(dept, 'config:update', { scope: 'record', record_type_id: info.lastInsertRowid });
    res.status(201).json({ id: info.lastInsertRowid, code });
  } catch (error) {
    if (/UNIQUE|duplicate key/i.test(String(error.message))) return res.status(409).json({ error: 'A register with this code already exists' });
    throw error;
  }
});

r.post('/record-types/:id/clone', auth, async (req, res) => {
  const source = await getRecordType(req.params.id);
  if (!canConfigure(req.user, source.department_id)) return res.status(403).json({ error: 'Only a department configurator can clone registers' });
  const body = req.body || {};
  const name = String(body.name || `${source.name} copy`).trim();
  const code = slugKey(body.code || `${source.code}_copy`);
  if (!name || name.length > 120) return res.status(400).json({ error: 'Register name must be 1 to 120 characters' });
  if (await db.prepare('SELECT id FROM record_types WHERE department_id=? AND code=?').get(source.department_id, code)) {
    return res.status(409).json({ error: 'A register with this code already exists' });
  }
  const definitions = await loadDefs({ recordTypeId: source.id });
  const cloneFields = definitions.map((definition) => {
    const field = normalizeField({
      ...definition, type: definition.type, options: definition.options, config: definition.config,
      rules: definition.rules, lookup: definition.lookup, visible_when: definition.visible_when,
      required_when: definition.required_when, view_roles: definition.view_roles,
      edit_roles: definition.edit_roles, sort: definition.sort,
    });
    return { key: definition.key, field };
  });
  validateFormulaDefinitions(cloneFields.map(({ key, field }) => ({ key, type: field.type, formula: field.formula })));
  const rules = await db.prepare('SELECT name,trigger,conditions,actions FROM rules WHERE record_type_id=? AND active=1').all(source.id);
  let newId;
  await db.transaction(async () => {
    newId = (await db.prepare(`INSERT INTO record_types (department_id,code,name,icon,title_field_key,status_field_key,config,approval_chain)
      VALUES (?,?,?,?,?,?,?,?)`).run(
      source.department_id, code, name, source.icon, source.title_field_key, source.status_field_key,
      source.config || '{}', source.approval_chain,
    )).lastInsertRowid;
    for (const { key, field } of cloneFields) await insertFieldDefinition(source.department_id, 'record', newId, key, field, req.user.id);
    for (const rule of rules) {
      await db.prepare(`INSERT INTO rules (department_id,record_type_id,name,trigger,conditions,actions,active,created_by,updated_at)
        VALUES (?,?,?,?,?,?,1,?,?)`).run(source.department_id, newId, rule.name, rule.trigger, rule.conditions, rule.actions, req.user.id, now());
    }
    await audit(req.user.id, 'clone', 'record_type', newId, { source_record_type_id: source.id, code });
    await writeSchemaSnapshot(source.department_id, 'register', req.user.id, newId, `Cloned register ${source.name}`);
  })();
  emitDept(source.department_id, 'config:update', { scope: 'record', record_type_id: newId });
  res.status(201).json({ id: newId, code, name, field_count: cloneFields.length });
});

r.put('/record-types/:id', auth, async (req, res) => {
  const type = await getRecordType(req.params.id);
  if (!canConfigure(req.user, type.department_id)) return res.status(403).json({ error: 'Not allowed' });
  const body = req.body || {};
  const name = body.name === undefined ? type.name : String(body.name).trim();
  if (!name || name.length > 120) return res.status(400).json({ error: 'Register name must be 1 to 120 characters' });
  const config = body.config === undefined ? parseJsonObject(type.config) : objectValue(body.config, 'config');
  const chain = body.approval_chain === undefined ? type.approval_chain : body.approval_chain === null ? null : JSON.stringify(body.approval_chain);
  await db.prepare(`UPDATE record_types SET name=?,icon=?,title_field_key=?,status_field_key=?,config=?,approval_chain=?,archived=?,active=?
    WHERE id=?`).run(
    name, body.icon === undefined ? type.icon : String(body.icon || '').slice(0, 20),
    body.title_field_key === undefined ? type.title_field_key : String(body.title_field_key || '') || null,
    body.status_field_key === undefined ? type.status_field_key : String(body.status_field_key || '') || null,
    JSON.stringify(config), chain, body.archived === true ? 1 : type.archived,
    body.archived === true ? 0 : body.active === false ? 0 : 1, type.id,
  );
  await audit(req.user.id, 'update', 'record_type', type.id, { name });
  await writeSchemaSnapshot(type.department_id, 'register', req.user.id, type.id, `Updated register ${name}`);
  emitDept(type.department_id, 'config:update', { scope: 'record', record_type_id: type.id });
  res.json({ id: type.id, name });
});

r.delete('/record-types/:id', auth, async (req, res) => {
  const type = await getRecordType(req.params.id);
  if (!canConfigure(req.user, type.department_id)) return res.status(403).json({ error: 'Not allowed' });
  await db.prepare('UPDATE record_types SET active=0,archived=1 WHERE id=?').run(type.id);
  await audit(req.user.id, 'archive', 'record_type', type.id);
  await writeSchemaSnapshot(type.department_id, 'register', req.user.id, type.id, `Archived register ${type.name}`);
  emitDept(type.department_id, 'config:update', { scope: 'record', record_type_id: type.id });
  res.json({ ok: true, archived: true });
});

r.get('/records', auth, async (req, res) => {
  const rt = await db.prepare('SELECT * FROM record_types WHERE id=?').get(Number(req.query.record_type));
  if (!rt) return res.status(404).json({ error: 'Register not found' });
  if (!canAccessDept(req.user, rt.department_id)) return res.status(403).json({ error: 'No access' });
  await getRecordType(rt.id);
  const definitions = await loadDefs({ recordTypeId: rt.id });
  const page = Math.max(1, Math.min(1000000, Number.parseInt(req.query.page, 10) || 1));
  const pageSize = Math.max(1, Math.min(100, Number.parseInt(req.query.page_size, 10) || 50));
  const clauses = ['r.record_type_id=?', 'r.department_id=?', 'r.deleted_at IS NULL'];
  const args = [rt.id, rt.department_id];
  if (registerPermissions(rt).ownerScope && !canManageDept(req.user, rt.department_id)) {
    clauses.push('r.created_by=?'); args.push(req.user.id);
  }
  const query = String(req.query.q || '').trim();
  if (query) {
    if (dialect === 'sqlite') {
      const tokens = searchTokens(query).map((token) => `"${token.replace(/"/g, '""')}"*`).join(' AND ');
      if (tokens) { clauses.push('r.id IN (SELECT CAST(record_id AS INTEGER) FROM records_fts WHERE records_fts MATCH ?)'); args.push(tokens); }
      else { clauses.push('LOWER(r.search_text) LIKE ?'); args.push(`%${query.toLowerCase()}%`); }
    } else {
      clauses.push(`to_tsvector('simple',COALESCE(r.title,'') || ' ' || COALESCE(r.search_text,'')) @@ plainto_tsquery('simple',?)`);
      args.push(query);
    }
  }
  const filter = req.query.filter && typeof req.query.filter === 'object' ? req.query.filter : {};
  for (const definition of definitions) {
    const value = filter[definition.key] ?? req.query[`filter[${definition.key}]`];
    if (value === undefined || value === '') continue;
    if (!fieldCanView(req.user, definition)) return res.status(403).json({ error: `You cannot filter by ${definition.label}` });
    if (dialect === 'sqlite') {
      clauses.push(`json_extract(r.data,?)=?`); args.push(`$."${definition.key}"`, String(value));
    } else {
      clauses.push(`r.data::jsonb ->> ? = ?`); args.push(definition.key, String(value));
    }
  }
  const where = clauses.join(' AND ');
  const total = (await db.prepare(`SELECT COUNT(*) AS count FROM records r WHERE ${where}`).get(...args)).count;
  const orderBy = recordOrder(rt, definitions, String(req.query.sort || 'id'), req.query.direction);
  const rows = await db.prepare(`SELECT r.* FROM records r WHERE ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`)
    .all(...args, pageSize, (page - 1) * pageSize);
  res.json({
    rows: rows.map((row) => publicRecord(req.user, definitions, row)),
    page, page_size: pageSize, total, pages: Math.ceil(total / pageSize),
    columns: definitions.filter((definition) => fieldCanView(req.user, definition)),
  });
});

r.post('/records', auth, async (req, res) => {
  try {
    const typeId = Number((req.body || {}).record_type_id);
    const rt = await db.prepare('SELECT * FROM record_types WHERE id=? AND active=1 AND COALESCE(archived,0)=0').get(typeId);
    if (!rt) return res.status(404).json({ error: 'Register not found' });
    return await writeRecordV2(req, res, rt);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message, ...(error.extra || {}) });
    throw error;
  }
});

r.get('/records/:id', auth, async (req, res, next) => {
  if (req.params.id === 'export') return next();
  const row = await db.prepare('SELECT * FROM records WHERE id=?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Record not found' });
  if (!canAccessDept(req.user, row.department_id)) return res.status(403).json({ error: 'No access' });
  if (row.deleted_at && !canManageDept(req.user, row.department_id) && req.user.role !== 'auditor') return res.status(404).json({ error: 'Record not found' });
  const rt = await getRecordType(row.record_type_id);
  if (registerPermissions(rt).ownerScope && Number(row.created_by) !== Number(req.user.id) && !canManageDept(req.user, rt.department_id)) {
    return res.status(404).json({ error: 'Record not found' });
  }
  const defs = await loadDefs({ recordTypeId: rt.id, includeArchived: true });
  res.json(publicRecord(req.user, defs, row));
});

r.put('/records/:id', auth, async (req, res) => {
  try {
    const existing = await db.prepare('SELECT * FROM records WHERE id=? AND deleted_at IS NULL').get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Record not found' });
    if (!canAccessDept(req.user, existing.department_id)) return res.status(403).json({ error: 'No access' });
    const rt = await getRecordType(existing.record_type_id);
    return await writeRecordV2(req, res, rt, existing);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message, ...(error.extra || {}) });
    throw error;
  }
});

r.delete('/records/:id', auth, async (req, res) => {
  const record = await db.prepare('SELECT * FROM records WHERE id=? AND deleted_at IS NULL').get(req.params.id);
  if (!record) return res.status(404).json({ error: 'Record not found' });
  if (!canAccessDept(req.user, record.department_id) || !canManageDept(req.user, record.department_id)) {
    return res.status(403).json({ error: 'Only a supervisor, head or owner can archive records' });
  }
  await getRecordType(record.record_type_id);
  const linked = await db.prepare('SELECT COUNT(*) AS count FROM record_links WHERE to_record_id=?').get(record.id);
  if (linked.count && req.query.force !== '1') return res.status(409).json({ error: 'Record is linked from other records', linked_count: linked.count });
  const timestamp = now();
  await db.transaction(async () => {
    await db.prepare('UPDATE records SET deleted_at=?,version=version+1,updated_at=? WHERE id=?').run(timestamp, timestamp, record.id);
    await db.prepare(`INSERT INTO record_events (record_id,user_id,type,changes,created_at) VALUES (?,?,?,?,?)`)
      .run(record.id, req.user.id, 'archived', '{}', timestamp);
    await audit(req.user.id, 'archive', 'record', record.id, { linked_count: linked.count });
  })();
  emitDept(record.department_id, 'record:change', { record_type_id: record.record_type_id, id: record.id });
  res.json({ ok: true, archived: true });
});

r.post('/records/:id/restore', auth, async (req, res) => {
  const record = await db.prepare('SELECT * FROM records WHERE id=?').get(req.params.id);
  if (!record) return res.status(404).json({ error: 'Record not found' });
  if (!canAccessDept(req.user, record.department_id) || !canManageDept(req.user, record.department_id)) return res.status(403).json({ error: 'Not allowed' });
  await getRecordType(record.record_type_id);
  if (!record.deleted_at) return res.status(409).json({ error: 'Record is not archived' });
  const timestamp = now();
  await db.transaction(async () => {
    await db.prepare('UPDATE records SET deleted_at=NULL,version=version+1,updated_at=? WHERE id=?').run(timestamp, record.id);
    await db.prepare(`INSERT INTO record_events (record_id,user_id,type,changes,created_at) VALUES (?,?,?,?,?)`)
      .run(record.id, req.user.id, 'restored', '{}', timestamp);
    await audit(req.user.id, 'restore', 'record', record.id);
  })();
  emitDept(record.department_id, 'record:change', { record_type_id: record.record_type_id, id: record.id });
  res.json({ ok: true, archived: false });
});

r.post('/records/bulk', auth, async (req, res) => {
  const body = req.body || {};
  const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(Number))] : [];
  const action = String(body.action || '');
  if (!ids.length || ids.length > 100 || ids.some((id) => !Number.isSafeInteger(id) || id < 1)) {
    return res.status(400).json({ error: 'ids must contain 1 to 100 valid record IDs' });
  }
  if (!['archive', 'restore', 'update'].includes(action)) return res.status(400).json({ error: 'Unsupported bulk action' });
  const records = await db.prepare(`SELECT * FROM records WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids);
  if (records.length !== ids.length) return res.status(404).json({ error: 'One or more records were not found' });
  if ((action === 'update' || action === 'archive') && records.some((record) => record.deleted_at)) {
    return res.status(409).json({ error: 'Archived records cannot be updated or archived again' });
  }
  if (action === 'restore' && records.some((record) => !record.deleted_at)) {
    return res.status(409).json({ error: 'All selected records must be archived before restoring' });
  }
  const typeId = records[0].record_type_id;
  const rt = await getRecordType(typeId);
  if (records.some((record) => record.record_type_id !== typeId || record.department_id !== rt.department_id)) {
    return res.status(400).json({ error: 'Bulk actions require records from one register and department' });
  }
  const permission = action === 'update' ? 'edit' : 'delete';
  if (!canAccessDept(req.user, rt.department_id) || !canWriteRegister(req.user, rt, permission)
    || (action === 'restore' && !canManageDept(req.user, rt.department_id))) {
    return res.status(403).json({ error: 'Bulk action is not allowed' });
  }
  if (action === 'update' && (!body.data || typeof body.data !== 'object' || Array.isArray(body.data))) {
    return res.status(400).json({ error: 'data must be an object for bulk updates' });
  }
  if (action === 'archive') {
    for (const record of records) {
      const links = await db.prepare('SELECT COUNT(*) AS count FROM record_links WHERE to_record_id=?').get(record.id);
      if (links.count) return res.status(409).json({ error: `Record ${record.id} is linked from other records`, record_id: record.id, linked_count: links.count });
    }
  }
  const timestamp = now(); const changed = [];
  await db.transaction(async () => {
    for (const record of records) {
      if (action === 'update') {
        const request = { ...req, body: { data: { ...rawData(record), ...body.data } } };
        changed.push(await writeRecordV2(request, null, rt, record, { inTransaction: true, deferEmit: true }));
      } else {
        const archived = action === 'archive';
        await db.prepare('UPDATE records SET deleted_at=?,version=version+1,updated_at=? WHERE id=?')
          .run(archived ? timestamp : null, timestamp, record.id);
        await db.prepare('INSERT INTO record_events (record_id,user_id,type,changes,created_at) VALUES (?,?,?,?,?)')
          .run(record.id, req.user.id, archived ? 'archived' : 'restored', '{}', timestamp);
        await audit(req.user.id, archived ? 'archive' : 'restore', 'record', record.id, { bulk: true });
        changed.push({ id: record.id });
      }
    }
  })();
  const ruleWarnings = [];
  for (const record of changed) {
    emitDept(rt.department_id, 'record:change', { record_type_id: rt.id, id: record.id });
    if (action === 'update') {
      const saved = await db.prepare('SELECT * FROM records WHERE id=?').get(record.id);
      ruleWarnings.push(...await runRecordRules(rt, saved, 'record_updated'));
    }
  }
  await audit(req.user.id, `bulk_${action}`, 'record', rt.id, { ids });
  res.json({
    ok: true, action, count: changed.length, ids: changed.map((record) => record.id),
    ...(ruleWarnings.length ? { rule_warnings: ruleWarnings } : {}),
  });
});

r.get('/records/:id/history', auth, async (req, res) => {
  const record = await db.prepare('SELECT id,department_id,record_type_id FROM records WHERE id=?').get(req.params.id);
  if (!record) return res.status(404).json({ error: 'Record not found' });
  if (!canAccessDept(req.user, record.department_id)) return res.status(403).json({ error: 'No access' });
  await getRecordType(record.record_type_id);
  const rows = await db.prepare(`SELECT e.*,u.full_name AS user_name FROM record_events e
    LEFT JOIN users u ON u.id=e.user_id WHERE e.record_id=? ORDER BY e.id DESC LIMIT 200`).all(record.id);
  res.json(rows.map((row) => ({ ...row, changes: parseJsonObject(row.changes) })));
});

r.get('/lookup/records', auth, async (req, res) => {
  const registerId = Number(req.query.register);
  const rt = await db.prepare('SELECT * FROM record_types WHERE id=? AND active=1 AND COALESCE(archived,0)=0').get(registerId);
  if (!rt) return res.status(404).json({ error: 'Register not found' });
  if (!canAccessDept(req.user, rt.department_id)) return res.status(403).json({ error: 'No access' });
  await getRecordType(rt.id);
  const defs = await loadDefs({ recordTypeId: rt.id });
  const displayKey = String(req.query.display_field_key || rt.title_field_key || '');
  const field = defs.find((definition) => definition.key === displayKey && fieldCanView(req.user, definition));
  const q = String(req.query.q || '').trim().toLowerCase();
  const rows = await db.prepare(`SELECT id,title,status,data FROM records WHERE record_type_id=? AND department_id=?
    AND deleted_at IS NULL ORDER BY id DESC LIMIT 500`).all(rt.id, rt.department_id);
  res.json(rows.map((row) => {
    const data = rawData(row);
    const label = String((field && data[field.key]) || `#${row.id}`);
    return { id: row.id, label, status: row.status };
  }).filter((row) => !q || row.label.toLowerCase().includes(q)).slice(0, 50));
});

r.get('/records/:id/links', auth, async (req, res) => {
  const record = await db.prepare('SELECT id,department_id,record_type_id FROM records WHERE id=?').get(req.params.id);
  if (!record) return res.status(404).json({ error: 'Record not found' });
  if (!canAccessDept(req.user, record.department_id)) return res.status(403).json({ error: 'No access' });
  await getRecordType(record.record_type_id);
  const cameraEnabled = await departmentHasModule(record.department_id, 'camera_wall');
  const [outgoing, incoming] = await Promise.all([
    db.prepare(`SELECT l.*,r.title FROM record_links l JOIN records r ON r.id=l.to_record_id
      JOIN record_types rt ON rt.id=r.record_type_id
      WHERE l.from_record_id=? AND r.department_id=? AND r.deleted_at IS NULL ${cameraEnabled ? '' : "AND rt.code<>'camera'"}`).all(record.id, record.department_id),
    db.prepare(`SELECT l.*,r.title FROM record_links l JOIN records r ON r.id=l.from_record_id
      JOIN record_types rt ON rt.id=r.record_type_id
      WHERE l.to_record_id=? AND r.department_id=? AND r.deleted_at IS NULL ${cameraEnabled ? '' : "AND rt.code<>'camera'"}`).all(record.id, record.department_id),
  ]);
  res.json({ links: outgoing, linked_from: incoming });
});

r.get('/records/export', auth, async (req, res) => {
  const rt = await db.prepare('SELECT * FROM record_types WHERE id=? AND active=1').get(Number(req.query.record_type));
  if (!rt) return res.status(404).json({ error: 'Register not found' });
  if (!canAccessDept(req.user, rt.department_id) || !canWriteRegister(req.user, rt, 'export')) return res.status(403).json({ error: 'Export is not allowed' });
  await getRecordType(rt.id);
  if (req.query.format && req.query.format !== 'csv') return res.status(400).json({ error: 'Only CSV export is available' });
  const definitions = (await loadDefs({ recordTypeId: rt.id })).filter((field) => fieldCanView(req.user, field));
  const rows = await db.prepare('SELECT id,data FROM records WHERE record_type_id=? AND department_id=? AND deleted_at IS NULL ORDER BY id')
    .all(rt.id, rt.department_id);
  const csv = [
    ['id', ...definitions.map((field) => field.label)].map(safeCsvCell).join(','),
    ...rows.map((row) => {
      const data = rawData(row);
      return [row.id, ...definitions.map((field) => data[field.key])].map(safeCsvCell).join(',');
    }),
  ].join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${rt.code}-records.csv"`);
  res.send(`\uFEFF${csv}`);
});

r.post('/records/import/preview', auth, async (req, res) => {
  const rt = await db.prepare('SELECT * FROM record_types WHERE id=? AND active=1').get(Number((req.body || {}).record_type_id));
  if (!rt) return res.status(404).json({ error: 'Register not found' });
  if (!canAccessDept(req.user, rt.department_id) || !canWriteRegister(req.user, rt, 'create')) return res.status(403).json({ error: 'Import is not allowed' });
  await getRecordType(rt.id);
  const text = String((req.body || {}).csv || '');
  if (!text || text.length > 2 * 1024 * 1024) return res.status(400).json({ error: 'CSV is empty or exceeds 2 MB' });
  const result = await prepareCsvImport(req, rt, text);
  res.json({ total: result.total, valid: result.prepared.length, errors: result.errors, preview: result.prepared.slice(0, 20) });
});

r.post('/records/import/apply', auth, async (req, res) => {
  const rt = await db.prepare('SELECT * FROM record_types WHERE id=? AND active=1').get(Number((req.body || {}).record_type_id));
  if (!rt) return res.status(404).json({ error: 'Register not found' });
  if (!canAccessDept(req.user, rt.department_id) || !canWriteRegister(req.user, rt, 'create')) return res.status(403).json({ error: 'Import is not allowed' });
  await getRecordType(rt.id);
  const text = String((req.body || {}).csv || '');
  if (!text || text.length > 2 * 1024 * 1024) return res.status(400).json({ error: 'CSV is empty or exceeds 2 MB' });
  const result = await prepareCsvImport(req, rt, text);
  if (result.errors.length) return res.status(400).json({ error: 'Import contains invalid rows; no records were created', errors: result.errors });
  const created = [];
  await db.transaction(async () => {
    for (const item of result.prepared) {
      const request = { ...req, body: { record_type_id: rt.id, data: item.data } };
      created.push(await writeRecordV2(request, null, rt, null, { inTransaction: true, deferEmit: true }));
    }
  })();
  const ruleWarnings = [];
  for (const record of created) {
    emitDept(rt.department_id, 'record:change', { record_type_id: rt.id, id: record.id });
    const saved = await db.prepare('SELECT * FROM records WHERE id=?').get(record.id);
    ruleWarnings.push(...await runRecordRules(rt, saved, 'record_created'));
  }
  res.status(201).json({
    imported: created.length, ids: created.map((record) => record.id),
    ...(ruleWarnings.length ? { rule_warnings: ruleWarnings } : {}),
  });
});

function safeCsvCell(value) {
  const text = value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  return `"${text.replace(/"/g, '""')}"`;
}

function csvRows(text) {
  const rows = []; let row = []; let cell = ''; let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') { row.push(cell); cell = ''; }
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((value) => value !== '')) rows.push(row);
      row = [];
    } else cell += char;
  }
  if (quoted) throw httpErr(400, 'CSV has an unclosed quoted value');
  row.push(cell);
  if (row.some((value) => value !== '')) rows.push(row);
  return rows;
}

async function prepareCsvImport(req, rt, text) {
  const rows = csvRows(text);
  if (rows.length < 1) throw httpErr(400, 'CSV needs a header row');
  if (rows.length - 1 > 1000) throw httpErr(400, 'Import is limited to 1,000 records');
  const definitions = await loadDefs({ recordTypeId: rt.id });
  const header = rows[0].map((label) => definitions.find((field) => field.key === label || field.label === label)?.key || label);
  const prepared = []; const errors = []; const uniqueValues = new Map();
  for (const [index, values] of rows.slice(1).entries()) {
    const input = {};
    header.forEach((key, column) => { if (definitions.some((field) => field.key === key)) input[key] = values[column] || ''; });
    try {
      const parsed = await parseRecordPayload({ user: req.user, body: { data: input } }, rt);
      const rowErrors = [];
      for (const field of definitions) {
        const value = parsed.data[field.key];
        if (!(field.rules && field.rules.unique) || value === undefined || value === '') continue;
        const seen = uniqueValues.get(field.id) || new Set();
        const serialized = JSON.stringify(value);
        if (seen.has(serialized)) rowErrors.push(`${field.label} must be unique within the import`);
        else { seen.add(serialized); uniqueValues.set(field.id, seen); }
      }
      if (rowErrors.length) errors.push({ row: index + 2, errors: rowErrors });
      else prepared.push({ row: index + 2, data: parsed.data });
    } catch (error) {
      errors.push({ row: index + 2, errors: [error.message] });
    }
  }
  return { total: rows.length - 1, prepared, errors };
}

module.exports = r;
