const { db, now } = require('./db');

async function writeSchemaSnapshot(departmentId, scope, userId, recordTypeId = null, note = null) {
  const [fields, recordTypes, trades, rules] = await Promise.all([
    db.prepare('SELECT * FROM field_defs WHERE department_id=? ORDER BY id').all(departmentId),
    db.prepare('SELECT * FROM record_types WHERE department_id=? ORDER BY id').all(departmentId),
    db.prepare('SELECT * FROM trades WHERE department_id=? ORDER BY id').all(departmentId),
    db.prepare('SELECT * FROM rules WHERE department_id=? ORDER BY id').all(departmentId),
  ]);
  const snapshot = JSON.stringify({ fields, record_types: recordTypes, trades, rules });
  return db.prepare(`INSERT INTO schema_versions
    (scope,department_id,record_type_id,snapshot,changed_by,created_at,note)
    VALUES (?,?,?,?,?,?,?)`).run(scope, departmentId, recordTypeId, snapshot, userId, now(), note);
}

async function restoreSnapshot(db, snapshot, departmentId, userId) {
  const stamp = now();
  for (const field of snapshot.fields || []) {
    await db.prepare(`UPDATE field_defs SET label=?,type=?,options=?,required=?,sort=?,config=?,default_value=?,help_text=?,
      placeholder=?,section=?,visible_when=?,required_when=?,rules=?,formula=?,lookup=?,view_roles=?,edit_roles=?,
      archived=?,archived_at=?,version=version+1,label_ur=?,help_text_ur=?,clear_when_hidden=?,updated_by=?
      WHERE id=? AND department_id=?`).run(
      field.label, field.type, field.options, field.required, field.sort, field.config || '{}', field.default_value,
      field.help_text, field.placeholder, field.section, field.visible_when, field.required_when, field.rules || '{}',
      field.formula, field.lookup, field.view_roles || '[]', field.edit_roles || '[]', field.archived || 0,
      field.archived_at, field.label_ur, field.help_text_ur, field.clear_when_hidden === undefined ? 1 : field.clear_when_hidden,
      userId, field.id, departmentId,
    );
  }
  const existingFieldIds = new Set((snapshot.fields || []).map((field) => Number(field.id)));
  const currentFields = await db.prepare('SELECT id FROM field_defs WHERE department_id=?').all(departmentId);
  for (const field of currentFields) {
    if (!existingFieldIds.has(Number(field.id))) {
      await db.prepare('UPDATE field_defs SET archived=1,archived_at=?,version=version+1 WHERE id=?').run(stamp, field.id);
    }
  }

  for (const type of snapshot.record_types || []) {
    await db.prepare(`UPDATE record_types SET code=?,name=?,icon=?,title_field_key=?,status_field_key=?,config=?,
      approval_chain=?,archived=?,active=? WHERE id=? AND department_id=?`).run(
      type.code, type.name, type.icon, type.title_field_key, type.status_field_key, type.config || '{}',
      type.approval_chain, type.archived || 0, type.active === undefined ? 1 : type.active, type.id, departmentId,
    );
  }
  const existingTypeIds = new Set((snapshot.record_types || []).map((type) => Number(type.id)));
  for (const type of await db.prepare('SELECT id FROM record_types WHERE department_id=?').all(departmentId)) {
    if (!existingTypeIds.has(Number(type.id))) {
      await db.prepare('UPDATE record_types SET active=0,archived=1 WHERE id=?').run(type.id);
    }
  }
  for (const trade of snapshot.trades || []) {
    await db.prepare(`UPDATE trades SET name=?,description=?,color=?,active=?,merged_into=? WHERE id=? AND department_id=?`).run(
      trade.name, trade.description, trade.color, trade.active, trade.merged_into, trade.id, departmentId,
    );
  }
  const existingTradeIds = new Set((snapshot.trades || []).map((trade) => Number(trade.id)));
  for (const trade of await db.prepare('SELECT id FROM trades WHERE department_id=?').all(departmentId)) {
    if (!existingTradeIds.has(Number(trade.id))) {
      await db.prepare('UPDATE trades SET active=0 WHERE id=?').run(trade.id);
    }
  }
  if (Array.isArray(snapshot.rules)) {
    for (const rule of snapshot.rules) {
      await db.prepare(`UPDATE rules SET record_type_id=?,name=?,trigger=?,conditions=?,actions=?,active=?,last_run_at=?,
        created_by=?,updated_at=? WHERE id=? AND department_id=?`).run(
        rule.record_type_id, rule.name, rule.trigger, rule.conditions || '{}', rule.actions || '[]',
        rule.active === undefined ? 1 : rule.active, rule.last_run_at, rule.created_by, stamp, rule.id, departmentId,
      );
    }
    const existingRuleIds = new Set(snapshot.rules.map((rule) => Number(rule.id)));
    for (const rule of await db.prepare('SELECT id FROM rules WHERE department_id=?').all(departmentId)) {
      if (!existingRuleIds.has(Number(rule.id))) {
        await db.prepare('UPDATE rules SET active=0,updated_at=? WHERE id=?').run(stamp, rule.id);
      }
    }
  }
}

module.exports = { writeSchemaSnapshot, restoreSnapshot };
