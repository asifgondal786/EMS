'use strict';

const { db } = require('./db');
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const FILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function attachFieldFiles({ scope, departmentId, entityId, data, definitions, userId }) {
  for (const field of definitions) {
    if (!['file', 'photo'].includes(field.type)) continue;
    const fileId = data[field.key];
    if (!fileId) continue;
    if (typeof fileId !== 'string' || !FILE_ID.test(fileId)) throw httpErr(400, `${field.label} must be uploaded first`);
    const file = await db.prepare(`SELECT id,created_by,entity_id FROM custom_field_files
      WHERE id=? AND department_id=? AND field_id=? AND scope=?`).get(
      fileId, departmentId, field.id, scope,
    );
    if (!file) throw httpErr(400, `${field.label} file upload is invalid or belongs to another field`);
    if (file.entity_id !== null && file.entity_id !== undefined) {
      if (Number(file.entity_id) !== Number(entityId)) throw httpErr(400, `${field.label} file is already attached elsewhere`);
      continue;
    }
    if (Number(file.created_by) !== Number(userId)) throw httpErr(403, `${field.label} upload belongs to another user`);
    await db.prepare('UPDATE custom_field_files SET entity_id=? WHERE id=? AND entity_id IS NULL')
      .run(entityId, fileId);
  }
}

module.exports = { attachFieldFiles };
