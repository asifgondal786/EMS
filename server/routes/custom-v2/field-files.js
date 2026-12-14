'use strict';

const crypto = require('node:crypto');
const asyncRouter = require('../../async-router');
const { db, now, audit } = require('../../db');
const storage = require('../../private-field-file-storage');
const {
  auth,
  canAccessDept,
  canManageDept,
  loadDefs,
  fieldCanView,
  fieldCanEdit,
  canConfigure,
  registerPermissions,
  canWriteRegister,
} = require('./shared');

const router = asyncRouter();
const MAX_FILE_BYTES = 3 * 1024 * 1024 - 1;
const DATA_URL = /^data:[^;,]+;base64,([A-Za-z0-9+/]*={0,2})$/;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

function httpErr(status, message, code) {
  return Object.assign(new Error(message), { status, code });
}

function sniffMime(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF'
    && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (bytes.length >= 5 && bytes.toString('ascii', 0, 5) === '%PDF-') return 'application/pdf';
  return null;
}

function parseUpload(body, fieldType) {
  const dataUrl = typeof body.data_url === 'string' ? body.data_url : '';
  const match = DATA_URL.exec(dataUrl);
  if (!match || match[1].length > 4 * Math.ceil(MAX_FILE_BYTES / 3)) {
    throw httpErr(400, 'Choose a supported file smaller than 3 MB');
  }
  const bytes = Buffer.from(match[1], 'base64');
  if (!bytes.length || bytes.length > MAX_FILE_BYTES || bytes.toString('base64') !== match[1]) {
    throw httpErr(413, 'Files must be smaller than 3 MB');
  }
  const mime = sniffMime(bytes);
  if (!mime || (fieldType === 'photo' && !IMAGE_TYPES.has(mime))) {
    throw httpErr(415, fieldType === 'photo'
      ? 'Photo fields accept JPEG, PNG or WebP images only'
      : 'File fields accept JPEG, PNG, WebP or PDF files only');
  }
  return { bytes, mime };
}

function safeFilename(value, mime) {
  const extension = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'application/pdf': '.pdf' }[mime];
  const source = String(value || '').normalize('NFKC').replace(/[\\/]/g, '_')
    .replace(/[\u0000-\u001f\u007f]/g, '').trim().replace(/^\.+/, '').slice(0, 120);
  const base = source.replace(/\.[^.]*$/, '').trim().slice(0, 110) || 'upload';
  return `${base}${extension}`;
}

async function uploadContext(user, body) {
  const fieldId = Number(body.field_id);
  const departmentId = Number(body.department_id);
  const scope = String(body.scope || '');
  if (!Number.isSafeInteger(fieldId) || fieldId < 1 || !Number.isSafeInteger(departmentId) || departmentId < 1
    || !['task', 'record', 'employee'].includes(scope)) {
    throw httpErr(400, 'Field and department are required');
  }
  if (user.role === 'auditor' || !canAccessDept(user, departmentId)) throw httpErr(403, 'No access');

  const definitions = await loadDefs({
    deptId: departmentId,
    scope,
    recordTypeId: body.record_type_id ? Number(body.record_type_id) : null,
  });
  const field = definitions.find((definition) => definition.id === fieldId);
  if (!field || !['file', 'photo'].includes(field.type)) throw httpErr(404, 'File field not found');
  if (!fieldCanEdit(user, field)) throw httpErr(403, 'You cannot edit this field');

  const entityId = body.entity_id ? Number(body.entity_id) : null;
  if (body.entity_id && (!Number.isSafeInteger(entityId) || entityId < 1)) throw httpErr(400, 'Invalid entity id');
  let recordTypeId = null;
  if (scope === 'record') {
    recordTypeId = Number(body.record_type_id);
    if (!Number.isSafeInteger(recordTypeId) || recordTypeId < 1 || Number(field.record_type_id) !== recordTypeId) {
      throw httpErr(400, 'Register does not match this file field');
    }
    const recordType = await db.prepare('SELECT * FROM record_types WHERE id=? AND department_id=?').get(recordTypeId, departmentId);
    if (!recordType) throw httpErr(404, 'Register not found');
    const operation = entityId ? 'edit' : 'create';
    if (!canWriteRegister(user, recordType, operation)) throw httpErr(403, `You cannot ${operation} records in this register`);
    if (entityId) {
      const record = await db.prepare('SELECT * FROM records WHERE id=? AND record_type_id=? AND deleted_at IS NULL').get(entityId, recordTypeId);
      if (!record) throw httpErr(404, 'Record not found');
      if (registerPermissions(recordType).ownerScope && Number(record.created_by) !== Number(user.id) && !canManageDept(user, departmentId)) {
        throw httpErr(403, 'You can only edit records you created');
      }
    }
  } else if (scope === 'employee') {
    if (!entityId || !canConfigure(user, departmentId)) throw httpErr(403, 'Only a department configurator can edit employee fields');
    const employee = await db.prepare('SELECT id FROM users WHERE id=? AND department_id=? AND active=1').get(entityId, departmentId);
    if (!employee) throw httpErr(404, 'Employee not found');
  } else if (entityId) {
    if (!canManageDept(user, departmentId)) throw httpErr(403, 'Only a supervisor, head or owner can edit tasks');
    const task = await db.prepare('SELECT id FROM tasks WHERE id=? AND department_id=?').get(entityId, departmentId);
    if (!task) throw httpErr(404, 'Task not found');
  }
  return { field, departmentId, entityId, recordTypeId, scope };
}

async function activeReference(user, file) {
  if (file.entity_id === null || file.entity_id === undefined) return null;
  if (file.scope === 'record') {
    const record = await db.prepare('SELECT * FROM records WHERE id=? AND department_id=?').get(file.entity_id, file.department_id);
    if (!record) return null;
    const recordType = await db.prepare('SELECT * FROM record_types WHERE id=?').get(record.record_type_id);
    if (!recordType || !canAccessDept(user, file.department_id)) return null;
    if (record.deleted_at && !canManageDept(user, file.department_id) && user.role !== 'auditor') return null;
    if (registerPermissions(recordType).ownerScope && Number(record.created_by) !== Number(user.id) && !canManageDept(user, file.department_id)) return null;
    const definitions = await loadDefs({ recordTypeId: recordType.id, includeArchived: true });
    const definition = definitions.find((item) => item.id === file.field_id);
    if (!definition || !fieldCanView(user, definition)) return null;
    return JSON.parse(record.data || '{}')[definition.key] === file.id ? { definition } : null;
  }
  if (file.scope === 'employee') {
    const employee = await db.prepare('SELECT * FROM users WHERE id=? AND department_id=? AND active=1').get(file.entity_id, file.department_id);
    if (!employee || !canAccessDept(user, file.department_id)) return null;
    const definitions = await loadDefs({ deptId: file.department_id, scope: 'employee', includeArchived: true });
    const definition = definitions.find((item) => item.id === file.field_id);
    const data = JSON.parse(employee.custom || '{}');
    if (!definition || !fieldCanView(user, definition) || data[definition.key] !== file.id) return null;
    return { definition };
  }
  if (file.scope === 'task') {
    const task = await db.prepare('SELECT * FROM tasks WHERE id=? AND department_id=?').get(file.entity_id, file.department_id);
    if (!task || !canAccessDept(user, file.department_id)
      || (user.role === 'field' && Number(task.assignee_id) !== Number(user.id))) return null;
    const definitions = await loadDefs({ deptId: file.department_id, scope: 'task', includeArchived: true });
    const definition = definitions.find((item) => item.id === file.field_id);
    const data = JSON.parse(task.custom || '{}');
    if (!definition || !fieldCanView(user, definition) || data[definition.key] !== file.id) return null;
    return { definition };
  }
  return null;
}

router.get('/field-files/capability', auth, async (_req, res) => {
  const capability = await storage.inspectAvailability();
  res.json({ available: capability.available, reason: capability.reason || null });
});

router.get('/field-files/orphans', auth, async (req, res) => {
  if (!['owner', 'auditor'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Only the owner or auditor can view orphaned field files' });
  }
  const files = await db.prepare(`SELECT f.id,f.department_id,f.field_id,f.scope,f.entity_id,
    f.byte_size,f.created_by,f.created_at,d.key,d.label,d.label_ur,u.full_name,u.username
    FROM custom_field_files f
    JOIN field_defs d ON d.id=f.field_id
    JOIN users u ON u.id=f.created_by
    ORDER BY f.created_at DESC,f.id`).all();
  const rows = [];
  for (const file of files) {
    let linked = false;
    if (file.entity_id !== null && file.entity_id !== undefined) {
      let entity = null;
      if (file.scope === 'record') {
        entity = await db.prepare(`SELECT data FROM records WHERE id=? AND department_id=?`).get(file.entity_id, file.department_id);
      } else if (file.scope === 'employee') {
        entity = await db.prepare(`SELECT custom FROM users WHERE id=? AND department_id=? AND active=1`).get(file.entity_id, file.department_id);
      } else if (file.scope === 'task') {
        entity = await db.prepare(`SELECT custom FROM tasks WHERE id=? AND department_id=?`).get(file.entity_id, file.department_id);
      }
      if (entity) {
        let data = {};
        try { data = JSON.parse(entity.data || entity.custom || '{}'); } catch { data = {}; }
        linked = data[file.key] === file.id;
      }
    }
    if (linked) continue;
    if (req.user.role === 'auditor') {
      rows.push({
        field: file.label_ur || file.label || file.key,
        size: Number(file.byte_size),
        created_at: file.created_at,
      });
    } else {
      rows.push({
        id: file.id,
        field: file.label_ur || file.label || file.key,
        field_label: file.label || file.key,
        field_label_ur: file.label_ur || null,
        size: Number(file.byte_size),
        created_at: file.created_at,
        uploader: file.full_name || file.username,
      });
    }
  }
  res.json({ rows, total: rows.length, dry_run: true });
});

router.post('/field-files', auth, async (req, res) => {
  const capability = await storage.inspectAvailability();
  if (!capability.available) {
    return res.status(503).json({
      error: 'Private custom field file storage is unavailable',
      code: 'custom_field_files_unavailable',
      reason: capability.reason || 'storage_unavailable',
      detail: capability.detail || null,
    });
  }
  const context = await uploadContext(req.user, req.body || {});
  const { bytes, mime } = parseUpload(req.body || {}, context.field.type);
  const id = crypto.randomUUID();
  const key = storage.createKey(id, mime);
  const originalName = safeFilename(req.body.name, mime);
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  await storage.put(key, bytes, mime);
  try {
    await db.transaction(async () => {
      await db.prepare(`INSERT INTO custom_field_files
        (id,department_id,field_id,scope,entity_id,storage_key,original_name,mime_type,byte_size,sha256,created_by,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        id, context.departmentId, context.field.id, context.scope, context.entityId, key,
        originalName, mime, bytes.length, digest, req.user.id, now(),
      );
      await audit(req.user.id, 'upload', 'custom_field_file', null, {
        file_id: id, department_id: context.departmentId, field_id: context.field.id, scope: context.scope, mime, size: bytes.length,
      });
    })();
  } catch (error) {
    try { await storage.remove(key); }
    catch (cleanupError) {
      console.error('Could not remove unreferenced custom field upload.', { code: cleanupError.code || 'UNKNOWN' });
    }
    throw error;
  }
  res.status(201).json({ file_id: id, name: originalName, mime, size: bytes.length, scanned: false });
});

router.get('/field-files/:id', auth, async (req, res) => {
  const file = await db.prepare('SELECT * FROM custom_field_files WHERE id=?').get(req.params.id);
  if (!file) return res.status(404).json({ error: 'File not found' });
  if (!canAccessDept(req.user, file.department_id)) return res.status(403).json({ error: 'No access' });
  const reference = await activeReference(req.user, file);
  if (!reference) return res.status(404).json({ error: 'File not found' });
  const bytes = await storage.get(file.storage_key);
  if (bytes.length !== Number(file.byte_size)
    || crypto.createHash('sha256').update(bytes).digest('hex') !== file.sha256
    || sniffMime(bytes) !== file.mime_type) {
    return res.status(502).json({ error: 'Stored file failed integrity validation' });
  }
  const asciiName = file.original_name.replace(/[^\x20-\x7e"]/g, '_').replace(/["\\]/g, '_');
  const disposition = file.mime_type === 'application/pdf' ? 'attachment' : 'inline';
  res.set({
    'Content-Type': file.mime_type,
    'Content-Length': String(bytes.length),
    'Content-Disposition': `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  });
  return res.send(bytes);
});

module.exports = router;
