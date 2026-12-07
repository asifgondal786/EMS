const { asyncRouter, db, now, audit, dialect, auth, canAccessDept, canManageDept, canConfigureDept, loadDefs, validate, slugKey, fieldCanView, fieldCanEdit, validateFormulaDefinitions, optionList, conditionsMatch, writeSchemaSnapshot, restoreSnapshot, emitDept, createTask, PRESETS, FIELD_TYPES, ROLES, httpErr, objectValue, arrayValue, normalizeOptions, normalizeRoles, normalizeField, exportField, normalizeConfiguration, fieldParams, insertFieldDefinition, rawData, visibleData, searchText, recordTitle, recordStatus, canConfigure, getField, getRecordType, assertFieldWritable, assertUniqueValues, assertLookups, syncRecordLinks, convertValue, valuesForField, typeChangePreview, writeConvertedValues, parseRecordPayload, updateFts, parseJsonObject, registerPermissions, canWriteRegister, publicRecord, searchTokens, recordOrder, writeRecordV2, RULE_TRIGGERS, RULE_OPERATORS, validateRuleCondition, normalizeRule, ruleActor, ruleTitle, runRule, runRecordRules, runDateRule, runDueRules } = require('./shared');
const r = asyncRouter();

r.get('/configuration/export', auth, async (req, res) => {
  const departmentId = Number(req.query.dept || req.user.department_id);
  if (!canConfigure(req.user, departmentId)) return res.status(403).json({ error: 'Only a department configurator can export configuration' });
  const [trades, recordTypes, taskFields, employeeFields] = await Promise.all([
    db.prepare('SELECT name,description,color,active FROM trades WHERE department_id=? ORDER BY name').all(departmentId),
    db.prepare('SELECT * FROM record_types WHERE department_id=? ORDER BY code').all(departmentId),
    loadDefs({ deptId: departmentId, scope: 'task', includeArchived: true }),
    loadDefs({ deptId: departmentId, scope: 'employee', includeArchived: true }),
  ]);
  const registers = [];
  for (const type of recordTypes) {
    const fields = await loadDefs({ recordTypeId: type.id, includeArchived: true });
    const rules = await db.prepare('SELECT name,trigger,conditions,actions,active FROM rules WHERE record_type_id=? ORDER BY id').all(type.id);
    registers.push({
      code: type.code, name: type.name, icon: type.icon, title_field_key: type.title_field_key,
      status_field_key: type.status_field_key, config: parseJsonObject(type.config),
      approval_chain: parseJsonObject(type.approval_chain, null), archived: Boolean(type.archived), active: Boolean(type.active),
      fields: fields.map((field) => exportField(field, recordTypes)),
      rules: rules.map((rule) => ({ ...rule, conditions: parseJsonObject(rule.conditions), actions: arrayValue(rule.actions, 'rule actions') })),
    });
  }
  res.json({
    format: 'ecms-custom-config-v2', exported_at: now(),
    configuration: {
      trades, registers,
      task_fields: taskFields.map((field) => exportField(field, recordTypes)),
      employee_fields: employeeFields.map((field) => exportField(field, recordTypes)),
    },
  });
});

r.post('/configuration/import/preview', auth, async (req, res) => {
  const departmentId = Number((req.body || {}).department_id || req.user.department_id);
  if (!canConfigure(req.user, departmentId)) return res.status(403).json({ error: 'Only a department configurator can import configuration' });
  const body = req.body || {};
  const source = body.configuration || body;
  const config = normalizeConfiguration(source);
  res.json({
    valid: true, mode: 'merge', department_id: departmentId,
    counts: {
      trades: config.trades.length, registers: config.registers.length,
      task_fields: config.task_fields.length, employee_fields: config.employee_fields.length,
      register_fields: config.registers.reduce((sum, register) => sum + register.fields.length, 0),
    },
  });
});

r.post('/configuration/import/apply', auth, async (req, res) => {
  const departmentId = Number((req.body || {}).department_id || req.user.department_id);
  if (!canConfigure(req.user, departmentId)) return res.status(403).json({ error: 'Only a department configurator can import configuration' });
  const body = req.body || {};
  const config = normalizeConfiguration(body.configuration || body);
  const timestamp = now(); const typeIds = new Map(); const counts = { trades: 0, registers: 0, fields: 0, rules: 0 };
  await db.transaction(async () => {
    for (const trade of config.trades) {
      const name = String(trade.name).trim();
      const existing = await db.prepare('SELECT id FROM trades WHERE department_id=? AND LOWER(name)=LOWER(?)').get(departmentId, name);
      if (existing) {
        await db.prepare('UPDATE trades SET description=?,color=?,active=? WHERE id=?')
          .run(trade.description || null, trade.color || null, trade.active === false ? 0 : 1, existing.id);
      } else {
        await db.prepare('INSERT INTO trades (department_id,name,description,color,active) VALUES (?,?,?,?,?)')
          .run(departmentId, name, trade.description || null, trade.color || null, trade.active === false ? 0 : 1);
      }
      counts.trades++;
    }
    for (const register of config.registers) {
      const existing = await db.prepare('SELECT * FROM record_types WHERE department_id=? AND code=?').get(departmentId, register.code);
      const configValue = JSON.stringify(objectValue(register.config, 'register config') || {});
      const approvalChain = register.approval_chain ? JSON.stringify(register.approval_chain) : null;
      let id;
      if (existing) {
        id = existing.id;
        await db.prepare(`UPDATE record_types SET name=?,icon=?,title_field_key=?,status_field_key=?,config=?,approval_chain=?,archived=?,active=?
          WHERE id=?`).run(
          register.name, String(register.icon || '📋').slice(0, 20), register.title_field_key || null,
          register.status_field_key || null, configValue, approvalChain, register.archived ? 1 : 0,
          register.active === false ? 0 : 1, id,
        );
      } else {
        id = (await db.prepare(`INSERT INTO record_types (department_id,code,name,icon,title_field_key,status_field_key,config,approval_chain,archived,active)
          VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
          departmentId, register.code, register.name, String(register.icon || '📋').slice(0, 20),
          register.title_field_key || null, register.status_field_key || null, configValue, approvalChain,
          register.archived ? 1 : 0, register.active === false ? 0 : 1,
        )).lastInsertRowid;
      }
      typeIds.set(register.code, id);
      counts.registers++;
    }
    const fieldGroups = [
      { scope: 'task', recordTypeId: null, fields: config.task_fields },
      { scope: 'employee', recordTypeId: null, fields: config.employee_fields },
      ...config.registers.map((register) => ({ scope: 'record', recordTypeId: typeIds.get(register.code), fields: register.fields })),
    ];
    for (const group of fieldGroups) {
      const definitions = [];
      for (const item of group.fields) {
        const key = slugKey(item.key || item.label);
        const rawLookup = item.lookup ? { ...item.lookup } : null;
        if (item.type === 'lookup_record' && rawLookup && rawLookup.register_code) {
          const targetId = typeIds.get(slugKey(rawLookup.register_code));
          if (!targetId) throw httpErr(400, `Unknown lookup register ${rawLookup.register_code}`);
          rawLookup.register_id = targetId;
          delete rawLookup.register_code;
        }
        const field = normalizeField({ ...item, lookup: rawLookup }, null, group.scope);
        const existing = await db.prepare(`SELECT * FROM field_defs WHERE department_id=? AND scope=? AND key=?
          AND COALESCE(record_type_id,0)=?`).get(departmentId, group.scope, key, group.recordTypeId || 0);
        if (existing && existing.type !== field.type) throw httpErr(409, `Field ${key} already exists with a different type; use the type conversion workflow`);
        if (existing) {
          await db.prepare(`UPDATE field_defs SET type=?,label=?,options=?,required=?,sort=?,config=?,default_value=?,help_text=?,
            placeholder=?,section=?,visible_when=?,required_when=?,rules=?,formula=?,lookup=?,view_roles=?,edit_roles=?,
            updated_by=?,version=version+1,label_ur=?,help_text_ur=?,clear_when_hidden=?,archived=?,archived_at=? WHERE id=?`).run(
            ...fieldParams(field).slice(0, 17), req.user.id, ...fieldParams(field).slice(17),
            item.archived ? 1 : 0, item.archived ? timestamp : null, existing.id,
          );
        } else {
          const info = await insertFieldDefinition(departmentId, group.scope, group.recordTypeId, key, field, req.user.id);
          if (item.archived) await db.prepare('UPDATE field_defs SET archived=1,archived_at=? WHERE id=?').run(timestamp, info.lastInsertRowid);
        }
        definitions.push({ key, type: field.type, formula: field.formula });
        counts.fields++;
      }
      try { validateFormulaDefinitions(definitions); }
      catch (error) { throw httpErr(400, error.message); }
    }
    for (const register of config.registers) {
      for (const rule of register.rules || []) {
        const ruleDefinitions = register.fields.map((item) => ({
          key: slugKey(item.key || item.label), type: item.type, formula: item.formula, archived: item.archived === true,
        }));
        const normalizedRule = normalizeRule(rule, ruleDefinitions, req.user);
        const existing = await db.prepare('SELECT id FROM rules WHERE record_type_id=? AND LOWER(name)=LOWER(?)')
          .get(typeIds.get(register.code), normalizedRule.name);
        const values = [
          normalizedRule.name, normalizedRule.trigger, JSON.stringify(normalizedRule.conditions),
          JSON.stringify(normalizedRule.actions), rule.active === false ? 0 : 1, req.user.id, timestamp,
        ];
        if (existing) {
          await db.prepare('UPDATE rules SET name=?,trigger=?,conditions=?,actions=?,active=?,created_by=?,updated_at=? WHERE id=?')
            .run(...values, existing.id);
        } else {
          await db.prepare(`INSERT INTO rules (department_id,record_type_id,name,trigger,conditions,actions,active,created_by,updated_at)
            VALUES (?,?,?,?,?,?,?,?,?)`).run(departmentId, typeIds.get(register.code), ...values);
        }
        counts.rules++;
      }
    }
    await audit(req.user.id, 'import_configuration', 'department', departmentId, counts);
    await writeSchemaSnapshot(departmentId, 'all', req.user.id, null, 'Imported custom-field configuration');
  })();
  emitDept(departmentId, 'config:update', { scope: 'all' });
  res.json({ ok: true, mode: 'merge', counts });
});

r.get('/register-presets', auth, async (req, res) => {
  res.json(PRESETS.map((preset) => ({
    id: preset.id, name: preset.name, name_ur: preset.name_ur || null, category: preset.category || null,
    icon: preset.icon || '📋', fields: preset.fields.length,
  })));
});

r.post('/register-presets/:id/apply', auth, async (req, res) => {
  const preset = PRESETS.find((item) => item.id === req.params.id);
  if (!preset) return res.status(404).json({ error: 'Register preset not found' });
  const departmentId = Number((req.body || {}).department_id || req.user.department_id);
  if (!canConfigure(req.user, departmentId)) return res.status(403).json({ error: 'Only a department configurator can apply presets' });
  const code = slugKey((req.body || {}).code || preset.id);
  const duplicate = await db.prepare('SELECT id FROM record_types WHERE department_id=? AND code=?').get(departmentId, code);
  if (duplicate) return res.status(409).json({ error: 'A register with this code already exists' });
  const fields = preset.fields.map((definition, index) => {
    const field = normalizeField({ ...definition, sort: index });
    return { key: slugKey(definition.key || definition.label), field };
  });
  try { validateFormulaDefinitions(fields.map(({ key, field }) => ({ key, type: field.type, formula: field.formula }))); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  const timestamp = now(); let recordTypeId;
  await db.transaction(async () => {
    const info = await db.prepare(`INSERT INTO record_types (department_id,code,name,icon,title_field_key,status_field_key,config,approval_chain)
      VALUES (?,?,?,?,?,?,?,?)`).run(
      departmentId, code, preset.name, preset.icon || '📋', fields[0] && fields[0].key, null, '{}', null,
    );
    recordTypeId = info.lastInsertRowid;
    for (const { key, field } of fields) {
      await insertFieldDefinition(departmentId, 'record', recordTypeId, key, field, req.user.id);
    }
    const presetDefinitions = fields.map(({ key, field }) => ({ ...field, key }));
    for (const rawRule of preset.rules || []) {
      const rule = normalizeRule(rawRule, presetDefinitions, req.user);
      await db.prepare(`INSERT INTO rules (department_id,record_type_id,name,trigger,conditions,actions,active,created_by,updated_at)
        VALUES (?,?,?,?,?,?,1,?,?)`).run(
        departmentId, recordTypeId, rule.name, rule.trigger,
        JSON.stringify(rule.conditions), JSON.stringify(rule.actions), req.user.id, timestamp,
      );
    }
    await audit(req.user.id, 'apply_preset', 'record_type', recordTypeId, { preset_id: preset.id, field_count: fields.length });
    await writeSchemaSnapshot(departmentId, 'register', req.user.id, recordTypeId, `Applied preset ${preset.name}`);
  })();
  emitDept(departmentId, 'config:update', { scope: 'record', record_type_id: recordTypeId });
  res.status(201).json({ id: recordTypeId, code, name: preset.name, field_count: fields.length });
});

module.exports = r;
