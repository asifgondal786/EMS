const { db } = require('./db');
const { calculateFields, validateFormulaDefinitions } = require('./formula');

const BASIC_ROLES = ['owner', 'head', 'supervisor', 'staff'];
const EMPTY = (value) => value === undefined || value === null || value === '';

function decode(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function parseDefinition(row) {
  return {
    ...row,
    required: Boolean(row.required),
    archived: Boolean(row.archived),
    clear_when_hidden: row.clear_when_hidden === undefined ? true : Boolean(row.clear_when_hidden),
    options: decode(row.options, null),
    config: decode(row.config, {}),
    rules: decode(row.rules, {}),
    lookup: decode(row.lookup, null),
    visible_when: decode(row.visible_when, null),
    required_when: decode(row.required_when, null),
    view_roles: decode(row.view_roles, []),
    edit_roles: decode(row.edit_roles, []),
  };
}

async function loadDefs({ deptId, scope, recordTypeId, includeArchived = false }) {
  const archivedClause = includeArchived ? '' : 'AND COALESCE(archived,0)=0';
  const rows = recordTypeId
    ? await db.prepare(`SELECT * FROM field_defs WHERE scope='record' AND record_type_id=? ${archivedClause} ORDER BY sort,id`).all(recordTypeId)
    : await db.prepare(`SELECT * FROM field_defs WHERE scope=? AND department_id=? ${archivedClause} ORDER BY sort,id`).all(scope, deptId);
  return rows.map(parseDefinition);
}

function conditionsMatch(condition, values) {
  if (!condition || typeof condition !== 'object') return true;
  if (Array.isArray(condition.all)) return condition.all.every((item) => conditionsMatch(item, values));
  if (Array.isArray(condition.any)) return condition.any.some((item) => conditionsMatch(item, values));
  const actual = values[condition.field];
  const expected = condition.value;
  switch (condition.op) {
    case 'eq': return actual === expected || String(actual ?? '') === String(expected ?? '');
    case 'ne': return !(actual === expected || String(actual ?? '') === String(expected ?? ''));
    case 'in': return Array.isArray(expected) && expected.some((value) => String(value) === String(actual));
    case 'not_in': return Array.isArray(expected) && !expected.some((value) => String(value) === String(actual));
    case 'gt': return compare(actual, expected) > 0;
    case 'gte': return compare(actual, expected) >= 0;
    case 'lt': return compare(actual, expected) < 0;
    case 'lte': return compare(actual, expected) <= 0;
    case 'empty': return EMPTY(actual) || (Array.isArray(actual) && actual.length === 0);
    case 'not_empty': return !(EMPTY(actual) || (Array.isArray(actual) && actual.length === 0));
    case 'contains':
      return Array.isArray(actual) ? actual.some((value) => String(value).includes(String(expected || '')))
        : String(actual ?? '').includes(String(expected || ''));
    default: throw new Error(`Unknown condition operator: ${condition.op}`);
  }
}

function compare(left, right) {
  if (left === undefined || left === null || right === undefined || right === null) return NaN;
  const a = Number(left); const b = Number(right);
  if (Number.isFinite(a) && Number.isFinite(b)) return a - b;
  const dateA = Date.parse(left); const dateB = Date.parse(right);
  if (Number.isFinite(dateA) && Number.isFinite(dateB)) return dateA - dateB;
  return String(left).localeCompare(String(right));
}

function optionList(definition) {
  const list = definition.options || definition.config.options || [];
  return list.map((option) => typeof option === 'string'
    ? { value: option, label: option, active: true }
    : { active: true, ...option, value: String(option.value), label: String(option.label ?? option.value) });
}

function validatePattern(pattern) {
  const source = String(pattern || '');
  if (source.length > 200 || /\\[1-9]|\(\?[=!<]|(?:\*|\+|\{\d+(?:,\d*)?\})\s*(?:\*|\+|\{)|\([^)]*(?:\*|\+|\{)[^)]*\)(?:\*|\+|\{)/.test(source)) {
    throw new Error('Pattern is too complex or unsafe');
  }
  try { return new RegExp(source); } catch { throw new Error('Pattern is invalid'); }
}

function validateField(definition, raw, previous, options) {
  const name = definition.label;
  const rules = definition.rules || {};
  const config = definition.config || {};
  const empty = EMPTY(raw) || (Array.isArray(raw) && raw.length === 0);
  const fail = (message) => { throw new Error(`${name} ${message}`); };
  if (empty) {
    if (options.required) fail('is required');
    return '';
  }

  if (definition.type === 'section') return undefined;
  if (definition.type === 'file' || definition.type === 'photo') {
    const fileId = String(raw);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(fileId)) {
      fail('must be uploaded through the secure file input');
    }
    return fileId;
  }
  if (definition.type === 'calculated') return undefined;

  if (['number', 'currency', 'percent', 'rating'].includes(definition.type)) {
    const number = Number(raw);
    if (!Number.isFinite(number)) fail('must be a finite number');
    if (rules.min !== undefined && number < Number(rules.min)) fail(`must be at least ${rules.min}`);
    if (rules.max !== undefined && number > Number(rules.max)) fail(`must be at most ${rules.max}`);
    if (definition.type === 'percent' && (number < 0 || number > 100)) fail('must be between 0 and 100');
    if (definition.type === 'rating') {
      const scale = Number(config.scale || 5);
      if (!Number.isInteger(number) || number < 1 || number > scale) fail(`must be between 1 and ${scale}`);
    }
    if (rules.step !== undefined) {
      const step = Number(rules.step);
      if (!Number.isFinite(step) || step <= 0 || Math.abs(number / step - Math.round(number / step)) > 1e-8) fail(`must use increments of ${rules.step}`);
    }
    return number;
  }

  if (definition.type === 'select' || definition.type === 'multiselect') {
    const values = definition.type === 'multiselect'
      ? (Array.isArray(raw) ? raw.map(String) : [String(raw)])
      : [String(raw)];
    const choices = optionList(definition);
    const invalid = values.find((value) => {
      const choice = choices.find((item) => item.value === value);
      return !choice || (!choice.active && !(Array.isArray(previous) ? previous.includes(value) : previous === value));
    });
    if (invalid !== undefined) fail('contains an inactive or invalid option');
    return definition.type === 'multiselect' ? [...new Set(values)] : values[0];
  }

  if (['date', 'datetime', 'time'].includes(definition.type)) {
    const text = String(raw);
    const valid = definition.type === 'date'
      ? /^\d{4}-\d{2}-\d{2}$/.test(text) && Number.isFinite(Date.parse(`${text}T00:00:00Z`))
      : definition.type === 'time'
        ? /^([01]\d|2[0-3]):[0-5]\d$/.test(text)
        : Number.isFinite(Date.parse(text));
    if (!valid) fail('must be a valid date/time');
    if (config.min && text < config.min) fail(`must be on or after ${config.min}`);
    if (config.max && text > config.max) fail(`must be on or before ${config.max}`);
    return text;
  }

  if (definition.type === 'checkbox') return raw === true || raw === 1 || raw === '1' || raw === 'true' || raw === 'on';
  if (['lookup_user', 'lookup_trade', 'lookup_record'].includes(definition.type)) {
    const id = Number(raw);
    if (!Number.isSafeInteger(id) || id < 1) fail('must select a valid item');
    return id;
  }
  if (definition.type === 'geo') {
    const text = typeof raw === 'object' ? `${raw.lat},${raw.lng}` : String(raw).trim();
    const match = text.match(/^(-?\d{1,2}(?:\.\d+)?),\s*(-?\d{1,3}(?:\.\d+)?)$/);
    if (!match || Math.abs(Number(match[1])) > 90 || Math.abs(Number(match[2])) > 180) fail('must contain valid latitude,longitude');
    return `${Number(match[1])},${Number(match[2])}`;
  }
  if (definition.type === 'signature_text') {
    if (previous && typeof previous === 'object' && String(previous.name) === String(raw)) return previous;
    return { name: String(raw).trim().slice(0, 120), signed_by: options.userId || null, signed_at: options.now || new Date().toISOString() };
  }

  const text = typeof raw === 'string' ? raw.trim() : String(raw);
  const maxLength = Number(rules.maxLength || config.maxLength || (definition.type === 'textarea' ? 10000 : 4000));
  const minLength = Number(rules.minLength || 0);
  if (text.length < minLength) fail(`must contain at least ${minLength} characters`);
  if (text.length > maxLength) fail(`must contain no more than ${maxLength} characters`);
  if (rules.pattern !== undefined && !validatePattern(rules.pattern).test(text)) fail(rules.pattern_message || 'has an invalid format');
  if (definition.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) fail('must be a valid email address');
  if (definition.type === 'url') {
    let url;
    try { url = new URL(text); } catch { fail('must be a valid URL'); }
    if (!['http:', 'https:'].includes(url.protocol)) fail('must use http or https');
  }
  if (definition.type === 'phone' && !/^[+()\d.\-\s]{3,40}$/.test(text)) fail('must be a valid phone number');
  return text;
}

function validate(defs, input, opts = {}) {
  const errors = [];
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const previous = opts.previous && typeof opts.previous === 'object' ? opts.previous : {};
  const data = { ...previous };
  for (const definition of defs) {
    if (definition.type === 'section' || definition.archived) continue;
    const visible = !definition.visible_when || conditionsMatch(definition.visible_when, { ...previous, ...source });
    if (!visible) {
      if (definition.clear_when_hidden) delete data[definition.key];
      continue;
    }
    const requiredByCondition = definition.required_when && conditionsMatch(definition.required_when, { ...previous, ...source });
    let raw = Object.prototype.hasOwnProperty.call(source, definition.key) ? source[definition.key] : previous[definition.key];
    if (EMPTY(raw) && !EMPTY(definition.default_value)) raw = definition.default_value;
    try {
      const value = validateField(definition, raw, previous[definition.key], {
        required: !opts.relax && (Boolean(definition.required) || Boolean(requiredByCondition)),
        userId: opts.userId,
        now: opts.now,
      });
      if (value === undefined) delete data[definition.key];
      else data[definition.key] = value;
    } catch (error) {
      errors.push(error.message);
    }
  }

  if (!errors.length) {
    try {
      validateFormulaDefinitions(defs);
      Object.assign(data, calculateFields(defs, data, opts.context || {}));
    } catch (error) {
      errors.push(error.message);
    }
  }
  return { ok: errors.length === 0, data, errors };
}

function fieldCanView(user, definition) {
  return !definition.view_roles?.length || definition.view_roles.includes(user.role);
}

function fieldCanEdit(user, definition) {
  const roles = definition.edit_roles?.length ? definition.edit_roles : BASIC_ROLES;
  return roles.includes(user.role);
}

const slugKey = (label) => String(label).toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'field';

module.exports = {
  loadDefs, validate, slugKey, conditionsMatch, fieldCanView, fieldCanEdit, validateFormulaDefinitions, optionList,
};
