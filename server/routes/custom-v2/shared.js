const asyncRouter = require('../../async-router');
const { db, now, audit, dialect } = require('../../db');
const { auth, canAccessDept, canManageDept, canConfigureDept } = require('../../auth');
const {
  loadDefs, validate, slugKey, fieldCanView, fieldCanEdit, validateFormulaDefinitions, optionList, conditionsMatch,
} = require('../../custom');
const { writeSchemaSnapshot, restoreSnapshot } = require('../../config-history');
const { attachFieldFiles } = require('../../custom-field-file-records');
const { emitDept, emitUser } = require('../../realtime');
const { createTask } = require('../tasks');
const { departmentHasModule } = require('../../department-modules');
const PRESETS = require('../../presets/registers.json');

const FIELD_TYPES = new Set([
  'text', 'textarea', 'number', 'date', 'datetime', 'select', 'multiselect', 'checkbox',
  'phone', 'url', 'email', 'time', 'currency', 'percent', 'rating', 'lookup_user',
  'lookup_trade', 'lookup_record', 'calculated', 'section', 'file', 'photo',
  'signature_text', 'geo', 'qr_code',
]);
const ROLES = new Set(['owner', 'head', 'supervisor', 'staff', 'field', 'auditor', 'itadmin']);
const httpErr = (status, error, extra) => Object.assign(new Error(error), {
  status, extra, ...(extra && extra.code ? { code: extra.code } : {}),
});

function objectValue(value, label) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch { throw httpErr(400, `${label} must be a JSON object`); }
}

function arrayValue(value, label) {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch { throw httpErr(400, `${label} must be a JSON array`); }
}

function normalizeOptions(value, type) {
  if (!['select', 'multiselect'].includes(type)) return null;
  let items = value;
  if (typeof items === 'string') {
    try { items = JSON.parse(items); } catch { items = items.split(','); }
  }
  if (!Array.isArray(items)) throw httpErr(400, 'Select fields need an options array');
  const seen = new Set();
  const result = items.map((item) => {
    const option = typeof item === 'string' ? { value: item, label: item } : item;
    const optionValue = String(option.value ?? '').trim();
    const label = String(option.label ?? option.value ?? '').trim();
    if (!optionValue || !label || optionValue.length > 100 || label.length > 100 || seen.has(optionValue)) {
      throw httpErr(400, 'Select options need unique values and labels up to 100 characters');
    }
    seen.add(optionValue);
    return { value: optionValue, label, color: option.color ? String(option.color).slice(0, 20) : null, active: option.active !== false };
  });
  if (!result.length || result.length > 100) throw httpErr(400, 'Select fields need 1 to 100 options');
  return result;
}

function normalizeRoles(value, label) {
  const roles = arrayValue(value, label).map(String);
  if (roles.some((role) => !ROLES.has(role))) throw httpErr(400, `${label} contains an unknown role`);
  return [...new Set(roles)];
}

function normalizeField(body, existing = null, fieldScope = null) {
  const type = String(body.type ?? (existing && existing.type) ?? '');
  const label = String(body.label ?? (existing && existing.label) ?? '').trim();
  if (!FIELD_TYPES.has(type)) throw httpErr(400, 'Unknown field type');
  if (!label || label.length > 100) throw httpErr(400, 'Field label must be 1 to 100 characters');
  const config = objectValue(body.config === undefined ? existing?.config : body.config, 'config') || {};
  const rules = objectValue(body.rules === undefined ? existing?.rules : body.rules, 'rules') || {};
  if (Object.hasOwn(rules, 'expiry_alert_days')) {
    const scope = body.scope === undefined ? fieldScope || existing?.scope : String(body.scope);
    if (type !== 'date' || scope !== 'employee') throw httpErr(400, 'Expiry alert thresholds only apply to employee date fields');
    let thresholds = rules.expiry_alert_days;
    if (typeof thresholds === 'string') thresholds = thresholds.trim() ? thresholds.split(',') : [];
    if (!Array.isArray(thresholds)) throw httpErr(400, 'Expiry alert thresholds must be a list of days');
    thresholds = thresholds.map((value) => {
      if (typeof value === 'number') return value;
      if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
      return NaN;
    });
    if (thresholds.length > 10 || thresholds.some((days) => !Number.isInteger(days) || days < 0 || days > 3650)
      || new Set(thresholds).size !== thresholds.length) {
      throw httpErr(400, 'Expiry alert thresholds must be unique whole days from 0 to 3650 (up to 10 values)');
    }
    if (thresholds.length) rules.expiry_alert_days = thresholds;
    else delete rules.expiry_alert_days;
  }
  const lookup = objectValue(body.lookup === undefined ? existing?.lookup : body.lookup, 'lookup');
  const visibleWhen = objectValue(body.visible_when === undefined ? existing?.visible_when : body.visible_when, 'visible_when');
  const requiredWhen = objectValue(body.required_when === undefined ? existing?.required_when : body.required_when, 'required_when');
  const options = normalizeOptions(body.options === undefined ? existing?.options : body.options, type);
  const viewRoles = normalizeRoles(body.view_roles === undefined ? existing?.view_roles : body.view_roles, 'view_roles');
  const editRoles = normalizeRoles(body.edit_roles === undefined ? existing?.edit_roles : body.edit_roles, 'edit_roles');
  const formula = body.formula === undefined ? (existing && existing.formula) : String(body.formula || '').trim() || null;
  if (type === 'calculated' && !formula) throw httpErr(400, 'Calculated fields need a formula');
  if (type === 'lookup_record' && (!lookup || !Number.isSafeInteger(Number(lookup.register_id)))) {
    throw httpErr(400, 'Record lookups need a register_id');
  }
  if (typeof rules.pattern === 'string' && rules.pattern.length > 200) throw httpErr(400, 'Validation pattern is too long');
  const required = body.required === undefined ? Boolean(existing && existing.required) : body.required === true || body.required === 1;
  const sort = body.sort === undefined ? Number(existing?.sort || 0) : Number(body.sort);
  if (!Number.isInteger(sort) || sort < 0 || sort > 100000) throw httpErr(400, 'Field order must be a non-negative integer');
  return {
    type, label, required, sort, options, config, rules, lookup, visibleWhen, requiredWhen, viewRoles, editRoles, formula,
    defaultValue: body.default_value === undefined ? (existing && existing.default_value) : body.default_value === null ? null : String(body.default_value),
    helpText: body.help_text === undefined ? (existing && existing.help_text) : String(body.help_text || '').slice(0, 1000) || null,
    placeholder: body.placeholder === undefined ? (existing && existing.placeholder) : String(body.placeholder || '').slice(0, 200) || null,
    section: body.section === undefined ? (existing && existing.section) : String(body.section || '').slice(0, 100) || null,
    labelUr: body.label_ur === undefined ? (existing && existing.label_ur) : String(body.label_ur || '').slice(0, 100) || null,
    helpTextUr: body.help_text_ur === undefined ? (existing && existing.help_text_ur) : String(body.help_text_ur || '').slice(0, 1000) || null,
    clearWhenHidden: body.clear_when_hidden === undefined ? existing?.clear_when_hidden !== false : body.clear_when_hidden !== false,
  };
}

function exportField(field, recordTypes) {
  const lookup = field.lookup ? { ...field.lookup } : null;
  if (lookup && lookup.register_id) {
    const target = recordTypes.find((type) => Number(type.id) === Number(lookup.register_id));
    if (target) { lookup.register_code = target.code; delete lookup.register_id; }
  }
  return {
    key: field.key, label: field.label, label_ur: field.label_ur, type: field.type, options: field.options,
    required: Boolean(field.required), sort: Number(field.sort || 0), config: field.config, default_value: field.default_value,
    help_text: field.help_text, help_text_ur: field.help_text_ur, placeholder: field.placeholder, section: field.section,
    visible_when: field.visible_when, required_when: field.required_when, rules: field.rules, formula: field.formula,
    lookup, view_roles: field.view_roles, edit_roles: field.edit_roles, clear_when_hidden: field.clear_when_hidden,
    archived: Boolean(field.archived),
  };
}

function normalizeConfiguration(input) {
  const config = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const trades = Array.isArray(config.trades) ? config.trades : [];
  const registers = Array.isArray(config.registers) ? config.registers : [];
  const taskFields = Array.isArray(config.task_fields) ? config.task_fields : [];
  const employeeFields = Array.isArray(config.employee_fields) ? config.employee_fields : [];
  if (trades.length > 200 || registers.length > 100 || taskFields.length > 200 || employeeFields.length > 200) {
    throw httpErr(400, 'Configuration exceeds the supported item limits');
  }
  const seenTrades = new Set();
  for (const trade of trades) {
    const name = String(trade.name || '').trim().toLowerCase();
    if (!name || name.length > 100 || seenTrades.has(name)) throw httpErr(400, 'Trade names must be unique and 1 to 100 characters');
    seenTrades.add(name);
  }
  const seenCodes = new Set();
  for (const register of registers) {
    register.code = slugKey(register.code || register.name);
    register.name = String(register.name || '').trim();
    if (!register.name || register.name.length > 120 || seenCodes.has(register.code)) throw httpErr(400, 'Register codes must be unique and names must be 1 to 120 characters');
    seenCodes.add(register.code);
    if (!Array.isArray(register.fields) || register.fields.length > 200) throw httpErr(400, `Register ${register.name} must include at most 200 fields`);
  }
  const normalized = { trades, registers, task_fields: taskFields, employee_fields: employeeFields };
  const scopes = [
    { fields: taskFields, scope: 'task' },
    { fields: employeeFields, scope: 'employee' },
    ...registers.map((register) => ({ fields: register.fields, scope: 'record', register })),
  ];
  for (const group of scopes) {
    const keys = new Set();
    const definitions = [];
    for (const item of group.fields) {
      const key = slugKey(item.key || item.label);
      if (keys.has(key)) throw httpErr(400, `Duplicate field key ${key}`);
      keys.add(key);
      let lookup = item.lookup;
      if (item.type === 'lookup_record' && lookup && lookup.register_code) {
        if (!seenCodes.has(slugKey(lookup.register_code))) throw httpErr(400, `Unknown lookup register ${lookup.register_code}`);
        lookup = { ...lookup, register_id: 1 };
      }
      const field = normalizeField({ ...item, lookup }, null, group.scope);
      definitions.push({ key, type: field.type, formula: field.formula });
    }
    try { validateFormulaDefinitions(definitions); }
    catch (error) { throw httpErr(400, error.message); }
  }
  return normalized;
}

function fieldParams(field) {
  return [
    field.type, field.label, field.options ? JSON.stringify(field.options) : null, field.required ? 1 : 0, field.sort,
    JSON.stringify(field.config), field.defaultValue, field.helpText, field.placeholder, field.section,
    field.visibleWhen ? JSON.stringify(field.visibleWhen) : null, field.requiredWhen ? JSON.stringify(field.requiredWhen) : null,
    JSON.stringify(field.rules), field.formula, field.lookup ? JSON.stringify(field.lookup) : null,
    JSON.stringify(field.viewRoles), JSON.stringify(field.editRoles), field.labelUr, field.helpTextUr,
    field.clearWhenHidden ? 1 : 0,
  ];
}

async function insertFieldDefinition(departmentId, scope, recordTypeId, key, field, actorId) {
  const params = fieldParams(field);
  return db.prepare(`INSERT INTO field_defs
    (department_id,scope,record_type_id,key,label,type,options,required,sort,config,default_value,help_text,placeholder,section,
     visible_when,required_when,rules,formula,lookup,view_roles,edit_roles,created_by,updated_by,version,label_ur,help_text_ur,clear_when_hidden)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?)`).run(
    departmentId, scope, recordTypeId, key, params[1], params[0], ...params.slice(2, 17),
    actorId, actorId, ...params.slice(17),
  );
}

function rawData(row, column = 'data') {
  try { return JSON.parse(row[column] || '{}'); } catch { throw httpErr(500, `Stored ${column} is invalid`); }
}

function visibleData(user, defs, data) {
  const out = {};
  for (const definition of defs) if (fieldCanView(user, definition) && Object.hasOwn(data, definition.key)) out[definition.key] = data[definition.key];
  return out;
}

function searchText(data) {
  return Object.values(data).flatMap((value) => Array.isArray(value) ? value : [value])
    .filter((value) => value !== null && value !== undefined)
    .map((value) => typeof value === 'object' ? JSON.stringify(value) : String(value))
    .join(' ')
    .replace(/<[^>]*>/g, ' ')
    .slice(0, 20000);
}

function recordTitle(rt, defs, data) {
  const key = rt.title_field_key || (defs.find((field) => /^(title|name|subject|item|camera_name)$/.test(field.key)) || {}).key;
  return String((key && data[key]) || Object.values(data).find((value) => typeof value === 'string' && value.trim()) || '').slice(0, 240);
}

function recordStatus(rt, defs, data) {
  const key = rt.status_field_key || (defs.find((field) => field.key === 'status') || {}).key;
  return key && data[key] !== undefined ? String(data[key]).slice(0, 80) : null;
}

function canConfigure(user, departmentId) {
  return canConfigureDept(user, departmentId);
}

async function getField(id) {
  const field = await db.prepare('SELECT * FROM field_defs WHERE id=?').get(id);
  if (!field) throw httpErr(404, 'Field not found');
  if (field.scope === 'record' && field.record_type_id) await getRecordType(field.record_type_id);
  return field;
}

async function getRecordType(id) {
  const type = await db.prepare('SELECT * FROM record_types WHERE id=?').get(id);
  if (!type) throw httpErr(404, 'Register not found');
  if (type.code === 'camera' && !await departmentHasModule(type.department_id, 'camera_wall')) {
    throw httpErr(404, 'Camera Wall is not enabled for this department', { code: 'department_module_disabled' });
  }
  return type;
}

function assertFieldWritable(user, definition, data, previous = {}) {
  if (Object.hasOwn(data, definition.key) && !fieldCanEdit(user, definition)
    && JSON.stringify(data[definition.key]) !== JSON.stringify(previous[definition.key])) {
    throw httpErr(403, `You cannot edit the ${definition.label} field`);
  }
}

async function assertUniqueValues(defs, data, departmentId, recordTypeId, excludeId) {
  for (const definition of defs) {
    if (!(definition.rules && definition.rules.unique) || data[definition.key] === undefined || data[definition.key] === '') continue;
    const query = definition.scope === 'task'
      ? 'SELECT id,custom AS data FROM tasks WHERE department_id=?'
      : definition.scope === 'employee'
        ? 'SELECT id,custom AS data FROM users WHERE department_id=? AND active=1'
        : 'SELECT id,data FROM records WHERE department_id=? AND record_type_id=? AND deleted_at IS NULL';
    const rows = await db.prepare(query).all(...(definition.scope === 'record' ? [departmentId, recordTypeId] : [departmentId]));
    for (const row of rows) {
      if (Number(row.id) === Number(excludeId)) continue;
      const current = rawData(row);
      if (JSON.stringify(current[definition.key]) === JSON.stringify(data[definition.key])) {
        throw httpErr(400, `${definition.label} must be unique`);
      }
    }
  }
}

async function assertLookups(defs, data, departmentId) {
  for (const definition of defs) {
    if (!['lookup_user', 'lookup_trade', 'lookup_record'].includes(definition.type)) continue;
    const id = data[definition.key];
    if (id === undefined || id === '') continue;
    let found;
    if (definition.type === 'lookup_user') {
      found = await db.prepare('SELECT id FROM users WHERE id=? AND department_id=? AND active=1').get(id, departmentId);
    } else if (definition.type === 'lookup_trade') {
      found = await db.prepare('SELECT id FROM trades WHERE id=? AND department_id=? AND active=1').get(id, departmentId);
    } else if (definition.type === 'lookup_record') {
      const targetTypeId = Number(definition.lookup && definition.lookup.register_id);
      found = await db.prepare(`SELECT id FROM records WHERE id=? AND department_id=? AND record_type_id=? AND deleted_at IS NULL`)
        .get(id, departmentId, targetTypeId);
    }
    if (!found) throw httpErr(400, `${definition.label} must reference an active item in this department`);
  }
}

async function syncRecordLinks(recordId, definitions, data) {
  await db.prepare('DELETE FROM record_links WHERE from_record_id=?').run(recordId);
  for (const definition of definitions) {
    if (definition.type !== 'lookup_record' || data[definition.key] === undefined || data[definition.key] === '') continue;
    await db.prepare(`INSERT INTO record_links (from_record_id,to_record_id,field_key,created_at) VALUES (?,?,?,?)`)
      .run(recordId, data[definition.key], definition.key, now());
  }
}

function convertValue(value, type) {
  if (value === null || value === undefined || value === '') return { ok: true, value };
  if (['number', 'currency', 'percent', 'rating'].includes(type)) {
    const number = Number(value);
    return Number.isFinite(number) ? { ok: true, value: number } : { ok: false };
  }
  if (type === 'checkbox') {
    if ([true, false].includes(value)) return { ok: true, value };
    if (['1', 1, 'true', 'yes', 'on'].includes(value)) return { ok: true, value: true };
    if (['0', 0, 'false', 'no', 'off'].includes(value)) return { ok: true, value: false };
    return { ok: false };
  }
  if (type === 'multiselect') return { ok: true, value: Array.isArray(value) ? value.map(String) : [String(value)] };
  if (type === 'select') return { ok: true, value: Array.isArray(value) ? String(value[0] || '') : String(value) };
  if (['text', 'textarea', 'phone', 'url', 'email', 'time', 'qr_code'].includes(type)) return { ok: true, value: String(value) };
  if (type === 'date' || type === 'datetime') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? { ok: false } : { ok: true, value: type === 'date' ? date.toISOString().slice(0, 10) : date.toISOString() };
  }
  return { ok: false };
}

async function valuesForField(field) {
  const query = field.scope === 'task'
    ? 'SELECT id,custom AS data FROM tasks WHERE department_id=?'
    : field.scope === 'employee'
      ? 'SELECT id,custom AS data FROM users WHERE department_id=? AND active=1'
      : 'SELECT id,data FROM records WHERE department_id=? AND record_type_id=? AND deleted_at IS NULL';
  const rows = await db.prepare(query).all(...(field.scope === 'record' ? [field.department_id, field.record_type_id] : [field.department_id]));
  return rows.map((row) => ({ id: row.id, data: rawData(row) })).filter((row) => Object.hasOwn(row.data, field.key));
}

async function typeChangePreview(field, targetType) {
  if (!FIELD_TYPES.has(targetType)) throw httpErr(400, 'Unknown field type');
  const rows = await valuesForField(field);
  const failures = []; let failedCount = 0;
  for (const row of rows) {
    const converted = convertValue(row.data[field.key], targetType);
    if (!converted.ok) {
      failedCount++;
      if (failures.length < 20) failures.push({ id: row.id, value: row.data[field.key] });
    }
  }
  return { total: rows.length, convertible: rows.length - failedCount, failed: failedCount, failures, target_type: targetType };
}

async function writeConvertedValues(field, targetType, timestamp, actorId) {
  const rows = await valuesForField(field);
  const convertedRows = rows.map((row) => {
    const converted = convertValue(row.data[field.key], targetType);
    if (!converted.ok) throw httpErr(400, `Value for ${field.label} in record ${row.id} cannot be converted`, { id: row.id });
    row.data[field.key] = converted.value;
    return row;
  });
  const table = field.scope === 'task' ? 'tasks' : field.scope === 'employee' ? 'users' : 'records';
  const column = field.scope === 'task' || field.scope === 'employee' ? 'custom' : 'data';
  for (const row of convertedRows) {
    const suffix = field.scope === 'record' ? ',version=version+1,updated_at=?'
      : field.scope === 'task' ? ',updated_at=?' : '';
    await db.prepare(`UPDATE ${table} SET ${column}=?${suffix} WHERE id=?`)
      .run(JSON.stringify(row.data), ...(suffix ? [timestamp, row.id] : [row.id]));
    if (field.scope === 'task') {
      await db.prepare(`INSERT INTO task_events (task_id,user_id,type,note,created_at) VALUES (?,?,?,?,?)`)
        .run(row.id, actorId, 'custom_field_type_change', `Converted ${field.key} to ${targetType}`, timestamp);
    } else if (field.scope === 'record') {
      await db.prepare(`INSERT INTO record_events (record_id,user_id,type,changes,created_at) VALUES (?,?,?,?,?)`)
        .run(row.id, actorId, 'field_type_change', JSON.stringify({ key: field.key, type: targetType }), timestamp);
    }
  }
}

async function parseRecordPayload(req, rt, existing = null) {
  const definitions = await loadDefs({ recordTypeId: rt.id });
  const oldData = existing ? rawData(existing) : {};
  const input = req.body && req.body.data;
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw httpErr(400, 'data must be an object');
  const nextValues = { ...oldData, ...input };
  for (const definition of definitions) {
    if (!definition.visible_when || conditionsMatch(definition.visible_when, nextValues)) continue;
    if (!Object.hasOwn(input, definition.key)) continue;
    const submitted = input[definition.key]; const previous = oldData[definition.key];
    const submittedEmpty = submitted === undefined || submitted === null || submitted === ''
      || (Array.isArray(submitted) && submitted.length === 0);
    const previousEmpty = previous === undefined || previous === null || previous === ''
      || (Array.isArray(previous) && previous.length === 0);
    if (!(submittedEmpty && previousEmpty) && JSON.stringify(submitted) !== JSON.stringify(previous)) {
      throw httpErr(400, `${definition.label} cannot be edited while hidden`);
    }
  }
  for (const definition of definitions) assertFieldWritable(req.user, definition, input, oldData);
  const result = validate(definitions, input, {
    previous: oldData, role: req.user.role, userId: req.user.id, now: now(),
  });
  if (!result.ok) throw httpErr(400, result.errors.join('; '));
  await assertLookups(definitions, result.data, rt.department_id);
  await assertUniqueValues(definitions, result.data, rt.department_id, rt.id, existing && existing.id);
  return { definitions, data: result.data };
}

async function updateFts(recordId, title, text) {
  if (dialect !== 'sqlite') return;
  await db.prepare('DELETE FROM records_fts WHERE record_id=?').run(recordId);
  await db.prepare('INSERT INTO records_fts (record_id,title,search_text) VALUES (?,?,?)').run(recordId, title, text);
}

function recordChanges(before, after) {
  const changes = {};
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) changes[key] = { from: before[key] ?? null, to: after[key] ?? null };
  }
  return changes;
}

function parseJsonObject(value, fallback = {}) {
  if (!value) return fallback;
  try { return typeof value === 'string' ? JSON.parse(value) : value; }
  catch { throw httpErr(500, 'Stored register configuration is invalid'); }
}

function registerPermissions(rt) {
  const config = parseJsonObject(rt.config);
  const permissions = config.permissions || {};
  return {
    create: permissions.create || ['owner', 'head', 'supervisor', 'staff', 'field'],
    edit: permissions.edit || ['owner', 'head', 'supervisor', 'staff'],
    delete: permissions.delete || ['owner', 'head', 'supervisor'],
    export: permissions.export || ['owner', 'head', 'supervisor', 'staff'],
    ownerScope: config.owner_scope === true,
  };
}

function canWriteRegister(user, rt, operation) {
  if (user.role === 'auditor' || !canAccessDept(user, rt.department_id)) return false;
  const rules = registerPermissions(rt);
  if (rules.ownerScope && operation !== 'create' && !canManageDept(user, rt.department_id)) {
    return operation === 'view' ? false : false;
  }
  return rules[operation].includes(user.role);
}

function publicRecord(user, definitions, row) {
  const data = rawData(row);
  return {
    ...row,
    data: visibleData(user, definitions, data),
  };
}

function searchTokens(query) {
  return String(query || '').match(/[A-Za-z0-9_\u0600-\u06FF]+/g) || [];
}

function recordOrder(rt, definitions, sort, direction) {
  const field = definitions.find((definition) => definition.key === sort);
  const dir = String(direction).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  if (field) {
    const path = `$."${field.key}"`;
    if (dialect === 'sqlite') {
      return field.type === 'number' || ['currency', 'percent', 'rating'].includes(field.type)
        ? `CAST(json_extract(r.data, '${path}') AS REAL) ${dir},r.id DESC`
        : `json_extract(r.data, '${path}') ${dir},r.id DESC`;
    }
    return field.type === 'number' || ['currency', 'percent', 'rating'].includes(field.type)
      ? `NULLIF(r.data::jsonb ->> '${field.key}','')::numeric ${dir},r.id DESC`
      : `r.data::jsonb ->> '${field.key}' ${dir},r.id DESC`;
  }
  const columns = new Set(['id', 'title', 'status', 'created_at', 'updated_at']);
  const column = columns.has(sort) ? sort : 'id';
  return `r.${column} ${dir},r.id DESC`;
}

async function writeRecordV2(req, res, rt, existing = null, options = {}) {
  const operation = existing ? 'edit' : 'create';
  await getRecordType(rt.id);
  if (!canWriteRegister(req.user, rt, operation)) return res.status(403).json({ error: `You cannot ${operation} records in this register` });
  if (existing && registerPermissions(rt).ownerScope && Number(existing.created_by) !== Number(req.user.id) && !canManageDept(req.user, rt.department_id)) {
    return res.status(403).json({ error: 'You can only edit records you created' });
  }
  const parsed = await parseRecordPayload(req, rt, existing);
  const { definitions, data } = parsed;
  const title = String((req.body || {}).title || recordTitle(rt, definitions, data)).trim().slice(0, 240);
  const status = recordStatus(rt, definitions, data);
  const text = searchText(data);
  const timestamp = now();
  const previous = existing ? rawData(existing) : {};
  const changes = recordChanges(previous, data);
  let id;
  const save = async () => {
    if (existing) {
      await db.prepare(`UPDATE records SET data=?,title=?,status=?,search_text=?,version=version+1,updated_at=?
        WHERE id=? AND department_id=?`).run(JSON.stringify(data), title, status, text, timestamp, existing.id, rt.department_id);
      id = existing.id;
    } else {
      id = (await db.prepare(`INSERT INTO records
        (record_type_id,department_id,data,title,status,search_text,created_by,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(rt.id, rt.department_id, JSON.stringify(data), title, status, text, req.user.id, timestamp, timestamp)).lastInsertRowid;
    }
    await db.prepare(`INSERT INTO record_events (record_id,user_id,type,changes,created_at) VALUES (?,?,?,?,?)`)
      .run(id, req.user.id, existing ? 'updated' : 'created', JSON.stringify(changes), timestamp);
    await attachFieldFiles({
      scope: 'record', departmentId: rt.department_id, entityId: id, data, definitions, userId: req.user.id,
    });
    await syncRecordLinks(id, definitions, data);
    await updateFts(id, title, text);
    await audit(req.user.id, existing ? 'update' : 'create', 'record', id, { type: rt.code, changed: changes });
  };
  if (options.inTransaction) await save();
  else await db.transaction(save)();
  if (!options.deferEmit) emitDept(rt.department_id, 'record:change', { record_type_id: rt.id, id });
  const saved = await db.prepare('SELECT * FROM records WHERE id=?').get(id);
  const result = publicRecord(req.user, definitions, saved);
  const ruleWarnings = options.skipRules || options.inTransaction
    ? [] : await runRecordRules(rt, saved, existing ? 'record_updated' : 'record_created');
  const response = ruleWarnings.length ? { ...result, rule_warnings: ruleWarnings } : result;
  if (res) res.status(existing ? 200 : 201).json(response);
  return response;
}

const RULE_TRIGGERS = new Set(['record_created', 'record_updated', 'record_saved', 'date_passed', 'status_for', 'date_within']);
const RULE_OPERATORS = new Set(['eq', 'ne', 'in', 'not_in', 'gt', 'gte', 'lt', 'lte', 'empty', 'not_empty', 'contains']);

function validateRuleCondition(condition, fieldKeys) {
  if (!condition || typeof condition !== 'object' || Array.isArray(condition)) throw httpErr(400, 'Rule conditions must be objects');
  if (Array.isArray(condition.all) || Array.isArray(condition.any)) {
    for (const child of condition.all || condition.any) validateRuleCondition(child, fieldKeys);
    return;
  }
  if (!fieldKeys.has(String(condition.field)) || !RULE_OPERATORS.has(condition.op)) {
    throw httpErr(400, 'Rule condition references an unknown field or operator');
  }
}

function normalizeRule(body, definitions, user) {
  const name = String(body.name || '').trim();
  const trigger = String(body.trigger || '');
  const conditions = objectValue(body.conditions, 'conditions') || {};
  const actions = arrayValue(body.actions, 'actions');
  if (!name || name.length > 120 || !RULE_TRIGGERS.has(trigger)) throw httpErr(400, 'Rule name or trigger is invalid');
  if (!actions.length || actions.length > 10) throw httpErr(400, 'Rules need 1 to 10 actions');
  const fieldKeys = new Set(['created_at', 'updated_at', ...definitions.map((field) => field.key)]);
  if (conditions.all || conditions.any) validateRuleCondition(conditions, fieldKeys);
  if (trigger === 'date_passed') {
    if (!fieldKeys.has(String(conditions.date_field || 'created_at'))) throw httpErr(400, 'Date rule references an unknown date field');
    const days = Number(conditions.days_after || 0);
    if (!Number.isInteger(days) || days < 0 || days > 3650) throw httpErr(400, 'Date rule days_after must be between 0 and 3650');
  }
  if (trigger === 'status_for') {
    const statusField = definitions.find((field) => field.key === String(conditions.status_field || 'status'));
    if (!statusField || !['select', 'text'].includes(statusField.type)) throw httpErr(400, 'Status-duration rules need a text or select status field');
    const statusValue = String(conditions.status_value || '').trim();
    const days = Number(conditions.days);
    if (!statusValue || !Number.isInteger(days) || days < 1 || days > 3650) throw httpErr(400, 'Status-duration rules need a status value and 1 to 3650 days');
    if (statusField.options && !optionList(statusField).some((option) => String(option.value) === statusValue && option.active !== false)) {
      throw httpErr(400, 'Status-duration rule value is not an active option');
    }
    conditions.status_field = statusField.key;
    conditions.status_value = statusValue;
    conditions.days = days;
  }
  if (trigger === 'date_within') {
    const dateField = String(conditions.date_field || '');
    const dateDefinition = definitions.find((field) => field.key === dateField && ['date', 'datetime'].includes(field.type));
    const days = Number(conditions.days_before);
    if (!dateDefinition || !Number.isInteger(days) || days < 0 || days > 3650) {
      throw httpErr(400, 'Date-window rules need a date field and 0 to 3650 days_before');
    }
    conditions.date_field = dateField;
    conditions.days_before = days;
  }
  const normalizedActions = actions.map((action) => {
    if (!action || typeof action !== 'object' || Array.isArray(action)) throw httpErr(400, 'Rule actions must be objects');
    if (action.type === 'create_task') {
      const title = String(action.title || '').trim();
      if (!title || title.length > 200) throw httpErr(400, 'Create-task actions need a title up to 200 characters');
      if (action.assignee !== undefined && action.assignee !== 'supervisor') throw httpErr(400, 'Rule-created tasks may only be assigned to a department supervisor');
      return { type: 'create_task', title, assignee: 'supervisor' };
    }
    if (action.type === 'alert') {
      const message = String(action.message || '').trim();
      if (!message || message.length > 300) throw httpErr(400, 'Alert actions need a message up to 300 characters');
      return { type: 'alert', message };
    }
    if (action.type === 'set_field') {
      const field = definitions.find((definition) => definition.key === action.key && definition.type !== 'calculated' && !definition.archived);
      if (!field || !Object.hasOwn(action, 'value')) throw httpErr(400, 'Set-field actions need an editable field and value');
      if (user && !fieldCanEdit(user, field)) throw httpErr(403, `You cannot configure a rule to edit ${field.label}`);
      return { type: 'set_field', key: field.key, value: action.value };
    }
    if (action.type === 'archive_record') return { type: 'archive_record' };
    throw httpErr(400, 'Unsupported rule action');
  });
  return { name, trigger, conditions, actions: normalizedActions };
}

async function ruleActor(rule, departmentId) {
  const creator = rule.created_by
    ? await db.prepare('SELECT * FROM users WHERE id=? AND active=1').get(rule.created_by) : null;
  if (creator && canConfigure(creator, departmentId)) return creator;
  return db.prepare(`SELECT * FROM users WHERE active=1 AND (department_id=? AND role='head' OR role='owner')
    ORDER BY CASE role WHEN 'head' THEN 0 ELSE 1 END LIMIT 1`).get(departmentId);
}

function ruleTitle(template, data, record) {
  return String(template).replace(/\{\{([a-z0-9_]+)\}\}/gi, (match, key) => {
    const value = Object.hasOwn(data, key) ? data[key] : record[key];
    return value === undefined || value === null ? '' : String(value);
  }).slice(0, 200);
}

async function runRule(rule, rt, record, runKey) {
  const claim = await db.prepare(`INSERT INTO rule_runs (rule_id,record_id,run_key,status,created_at)
    VALUES (?,?,?,'running',?) ON CONFLICT(rule_id,run_key) DO NOTHING`).run(rule.id, record.id, runKey, now());
  if (!claim.changes) return null;
  try {
    const actor = await ruleActor(rule, rt.department_id);
    if (!actor) throw new Error('No active department configurator can run this rule');
    let data = rawData(record);
    for (const action of arrayValue(rule.actions, 'rule actions')) {
      if (action.type === 'create_task') {
        const assignee = await db.prepare(`SELECT id FROM users WHERE department_id=? AND active=1
          AND role IN ('supervisor','head') ORDER BY CASE role WHEN 'supervisor' THEN 0 ELSE 1 END,id LIMIT 1`).get(rt.department_id);
        if (!assignee) throw new Error('No active supervisor is available for rule-created tasks');
        await createTask(actor, {
          department_id: rt.department_id, assignee_id: assignee.id,
          title: ruleTitle(action.title, data, record), description: `Automatically created by register rule: ${rule.name}`,
        }, { relax: true });
      } else if (action.type === 'alert') {
        const owner = rule.created_by
          ? await db.prepare('SELECT id,department_id,role,active FROM users WHERE id=?').get(rule.created_by) : null;
        const recipient = owner && owner.active && canConfigure(owner, rt.department_id) ? owner : actor;
        emitUser(recipient.id, 'notify', {
          user_id: recipient.id,
          text: ruleTitle(action.message, data, record),
        });
      } else if (action.type === 'set_field') {
        data = { ...data, [action.key]: action.value };
        await writeRecordV2({ user: actor, body: { data } }, null, rt, record, { skipRules: true });
        record = await db.prepare('SELECT * FROM records WHERE id=?').get(record.id);
        data = rawData(record);
      } else if (action.type === 'archive_record') {
        const stamp = now();
        await db.prepare('UPDATE records SET deleted_at=?,version=version+1,updated_at=? WHERE id=? AND deleted_at IS NULL')
          .run(stamp, stamp, record.id);
        await db.prepare('INSERT INTO record_events (record_id,user_id,type,changes,created_at) VALUES (?,?,?,?,?)')
          .run(record.id, actor.id, 'rule_archived', JSON.stringify({ rule_id: rule.id }), stamp);
        await audit(actor.id, 'rule_archive', 'record', record.id, { rule_id: rule.id });
      }
    }
    await db.prepare("UPDATE rule_runs SET status='completed',detail=? WHERE rule_id=? AND run_key=?")
      .run(JSON.stringify({ action_count: rule.actions.length }), rule.id, runKey);
    await db.prepare('UPDATE rules SET last_run_at=?,updated_at=? WHERE id=?').run(now(), now(), rule.id);
    return null;
  } catch (error) {
    await db.prepare("UPDATE rule_runs SET status='failed',detail=? WHERE rule_id=? AND run_key=?")
      .run(String(error.message).slice(0, 1000), rule.id, runKey);
    return `${rule.name}: ${error.message}`;
  }
}

async function runRecordRules(rt, record, event) {
  const rules = await db.prepare(`SELECT * FROM rules WHERE department_id=? AND record_type_id=? AND active=1
    AND trigger IN ('record_saved',?) ORDER BY id`).all(rt.department_id, rt.id, event);
  const warnings = [];
  for (const rule of rules) {
    const data = rawData(record);
    let matches;
    try { matches = conditionsMatch(parseJsonObject(rule.conditions), { ...data, ...record }); }
    catch (error) { warnings.push(`${rule.name}: ${error.message}`); continue; }
    if (!matches) continue;
    const warning = await runRule(rule, rt, record, `${event}:${record.id}:${record.version}`);
    if (warning) warnings.push(warning);
  }
  return warnings;
}

function clockMillis(clock) {
  const value = typeof clock === 'function' ? clock() : Date.now();
  const time = value instanceof Date ? value.getTime() : Number(value);
  if (!Number.isFinite(time)) throw new TypeError('Rule clock must return a valid date or timestamp');
  return time;
}

async function statusStartedAt(recordId, statusField, statusValue, createdAt) {
  const events = await db.prepare('SELECT changes,created_at FROM record_events WHERE record_id=? ORDER BY id DESC').all(recordId);
  for (const event of events) {
    const changes = JSON.parse(event.changes || '{}');
    if (!Object.hasOwn(changes, statusField)) continue;
    if (String(changes[statusField].to ?? '') !== String(statusValue)) return null;
    const time = Date.parse(event.created_at);
    return Number.isFinite(time) ? time : null;
  }
  const time = Date.parse(createdAt);
  return Number.isFinite(time) ? time : null;
}

function ruleExtraConditionsMatch(conditions, values) {
  if (Array.isArray(conditions.all) && !conditions.all.every((condition) => conditionsMatch(condition, values))) return false;
  if (Array.isArray(conditions.any) && !conditions.any.some((condition) => conditionsMatch(condition, values))) return false;
  return true;
}

async function runDateRule(rule, clock = () => Date.now()) {
  const rt = await db.prepare('SELECT * FROM record_types WHERE id=? AND active=1').get(rule.record_type_id);
  if (!rt) return { checked: 0, matched: 0, warnings: [] };
  const condition = parseJsonObject(rule.conditions);
  const dateField = String(condition.date_field || 'created_at');
  const days = Number(condition.days_after || 0);
  const currentTime = clockMillis(clock);
  const records = await db.prepare(`SELECT * FROM records WHERE record_type_id=? AND department_id=? AND deleted_at IS NULL
    ORDER BY id DESC LIMIT 1000`).all(rt.id, rt.department_id);
  let matched = 0; const warnings = [];
  for (const record of records) {
    const data = rawData(record);
    const values = { ...data, ...record };
    if (rule.trigger === 'status_for') {
      const statusField = String(condition.status_field || 'status');
      if (String(data[statusField] ?? '') !== String(condition.status_value ?? '')) continue;
      if (!ruleExtraConditionsMatch(condition, values)) continue;
      const started = await statusStartedAt(record.id, statusField, condition.status_value, record.created_at);
      if (!Number.isFinite(started) || started + Number(condition.days) * 86400000 > currentTime) continue;
      matched++;
      const runKey = `status_for:${record.id}:${statusField}:${condition.status_value}:${started}`;
      const warning = await runRule(rule, rt, record, runKey);
      if (warning) warnings.push(warning);
      continue;
    }
    if (rule.trigger === 'date_within') {
      if (!ruleExtraConditionsMatch(condition, values)) continue;
      const dateValue = data[dateField];
      const due = Date.parse(dateValue);
      const dateOnly = typeof dateValue === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateValue);
      const windowStart = dateOnly ? Math.floor(currentTime / 86400000) * 86400000 : currentTime;
      const windowEnd = windowStart + Number(condition.days_before) * 86400000;
      if (!Number.isFinite(due) || due < windowStart || due > windowEnd) continue;
      matched++;
      const warning = await runRule(rule, rt, record, `date_within:${record.id}:${dateField}:${dateValue}`);
      if (warning) warnings.push(warning);
      continue;
    }
    if (!conditionsMatch(condition, values)) continue;
    const dateValue = dateField === 'created_at' || dateField === 'updated_at' ? record[dateField] : data[dateField];
    const base = Date.parse(dateValue);
    if (!Number.isFinite(base) || base + days * 86400000 > currentTime) continue;
    matched++;
    const warning = await runRule(rule, rt, record, `date_passed:${record.id}:${dateField}:${dateValue}`);
    if (warning) warnings.push(warning);
  }
  return { checked: records.length, matched, warnings };
}

async function runDueRules(clock = () => Date.now()) {
  const rules = await db.prepare("SELECT * FROM rules WHERE active=1 AND trigger IN ('date_passed','status_for','date_within') ORDER BY id").all();
  for (const rule of rules) {
    const result = await runDateRule(rule, clock);
    for (const warning of result.warnings) console.error('Register rule failed:', warning);
  }
}

const ruleScheduler = setInterval(() => {
  runDueRules().catch((error) => console.error('Register rule scheduler failed:', error));
}, 60 * 60 * 1000);
if (typeof ruleScheduler.unref === 'function') ruleScheduler.unref();

function stopRuleScheduler() {
  clearInterval(ruleScheduler);
}

module.exports = { asyncRouter, db, now, audit, dialect, auth, canAccessDept, canManageDept, canConfigureDept, loadDefs, validate, slugKey, fieldCanView, fieldCanEdit, validateFormulaDefinitions, optionList, conditionsMatch, writeSchemaSnapshot, restoreSnapshot, emitDept, createTask, PRESETS, FIELD_TYPES, ROLES, httpErr, objectValue, arrayValue, normalizeOptions, normalizeRoles, normalizeField, exportField, normalizeConfiguration, fieldParams, insertFieldDefinition, rawData, visibleData, searchText, recordTitle, recordStatus, canConfigure, getField, getRecordType, assertFieldWritable, assertUniqueValues, assertLookups, syncRecordLinks, convertValue, valuesForField, typeChangePreview, writeConvertedValues, parseRecordPayload, updateFts, recordChanges, parseJsonObject, registerPermissions, canWriteRegister, publicRecord, searchTokens, recordOrder, writeRecordV2, RULE_TRIGGERS, RULE_OPERATORS, validateRuleCondition, normalizeRule, ruleActor, ruleTitle, runRule, runRecordRules, runDateRule, runDueRules };
module.exports.stopRuleScheduler = stopRuleScheduler;
