// Validation helper for custom fields (used by tasks, records and employees).
const { db } = require('./db');

async function loadDefs({ deptId, scope, recordTypeId }) {
  const rows = recordTypeId
    ? await db.prepare("SELECT * FROM field_defs WHERE scope='record' AND record_type_id=? ORDER BY sort, id").all(recordTypeId)
    : await db.prepare('SELECT * FROM field_defs WHERE scope=? AND department_id=? ORDER BY sort, id').all(scope, deptId);
  return rows.map((r) => ({ ...r, options: r.options ? JSON.parse(r.options) : null }));
}

// opts.relax = skip "required" checks (used for tasks created quickly from chat; details can be filled in later).
// Returns { ok, data, errors }. Unknown keys are dropped; values are coerced to the declared type.
function validate(defs, input, opts = {}) {
  const data = {}; const errors = [];
  const src = input && typeof input === 'object' ? input : {};
  for (const d of defs) {
    let v = src[d.key];
    const empty = v === undefined || v === null || v === '';
    if (empty) {
      if (d.required && !opts.relax && d.type !== 'checkbox') errors.push(`${d.label} is required`);
      if (d.type === 'checkbox') data[d.key] = false;
      continue;
    }
    switch (d.type) {
      case 'number': v = Number(v); if (Number.isNaN(v)) { errors.push(`${d.label} must be a number`); continue; } break;
      case 'checkbox': v = v === true || v === 'true' || v === 1 || v === '1' || v === 'on'; break;
      case 'select':
        if (d.options && !d.options.includes(String(v))) { errors.push(`${d.label}: invalid option`); continue; }
        v = String(v); break;
      case 'date': case 'datetime':
        if (Number.isNaN(Date.parse(v))) { errors.push(`${d.label}: invalid date`); continue; }
        v = String(v); break;
      default: v = String(v).slice(0, 4000);
    }
    data[d.key] = v;
  }
  return { ok: errors.length === 0, data, errors };
}

const slugKey = (label) => String(label).toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'field';

module.exports = { loadDefs, validate, slugKey };
