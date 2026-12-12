const crypto = require('node:crypto');
const asyncRouter = require('../async-router');
const { db, now, audit } = require('../db');
const { auth, canAccessDept, canManageDept } = require('../auth');
const { emitDept } = require('../realtime');
const privateStorage = require('../private-document-storage');
const { departmentHasModule } = require('../department-modules');

const r = asyncRouter();
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const MAX_PDF_BYTES = 3 * 1024 * 1024;
const PDF_DATA_URL = /^data:application\/pdf;base64,([A-Za-z0-9+/]+={0,2})$/;
const FIELD_TYPES = new Set(['text', 'textarea', 'date', 'number', 'select']);
const DOC_STATUSES = new Set(['draft', 'review', 'approved', 'returned', 'issued']);
const DISPATCH_STATUSES = new Set(['registered', 'in_progress', 'replied', 'closed', 'filed']);

async function clericalDepartment() {
  const department = await db.prepare("SELECT id FROM departments WHERE code='CLER' AND active=1 ORDER BY id LIMIT 1").get();
  return department && await departmentHasModule(department.id, 'clerical') ? department : null;
}

function isClericalManager(user, departmentId) {
  return user.role !== 'auditor' && canManageDept(user, departmentId);
}

function canReadDocument(user, document) {
  return canAccessDept(user, document.department_id)
    && (user.role === 'auditor' || user.role === 'itadmin' || canManageDept(user, document.department_id) || document.created_by === user.id);
}

function parseFields(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 30) {
    throw httpErr(400, 'Templates need between 1 and 30 fields');
  }
  const keys = new Set();
  return value.map((field) => {
    if (!field || typeof field !== 'object' || Array.isArray(field)) throw httpErr(400, 'Each template field must be an object');
    const key = String(field.key || '').trim().toLowerCase();
    const label = String(field.label || '').trim();
    const type = String(field.type || 'text').trim();
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(key) || keys.has(key) || !label || label.length > 100 || !FIELD_TYPES.has(type)) {
      throw httpErr(400, 'Template fields need unique keys, labels up to 100 characters, and supported types');
    }
    keys.add(key);
    const result = { key, label, type, required: field.required === true };
    if (type === 'select') {
      const options = Array.isArray(field.options) ? field.options.map((option) => String(option).trim()).filter(Boolean) : [];
      if (options.length < 1 || options.length > 30 || options.some((option) => option.length > 100)) {
        throw httpErr(400, `Select field ${key} needs 1 to 30 options`);
      }
      result.options = [...new Set(options)];
    }
    if (['text', 'textarea'].includes(type)) {
      const maxLength = field.max_length === undefined ? 1000 : Number(field.max_length);
      if (!Number.isInteger(maxLength) || maxLength < 1 || maxLength > 5000) throw httpErr(400, `Invalid max_length for ${key}`);
      result.max_length = maxLength;
    }
    return result;
  });
}

function validateTemplate(body) {
  const code = String(body.code || '').trim().toUpperCase();
  const name = String(body.name || '').trim();
  const description = String(body.description || '').trim();
  const content = String(body.body || '');
  const fields = parseFields(body.fields);
  if (!/^[A-Z0-9][A-Z0-9_-]{1,39}$/.test(code) || !name || name.length > 120 || description.length > 500 || !content.trim() || content.length > 12000) {
    throw httpErr(400, 'Enter a valid template code, name, body and fields');
  }
  const keys = new Set(fields.map((field) => field.key));
  const placeholders = [...content.matchAll(/\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/g)].map((match) => match[1]);
  if (!placeholders.length || placeholders.some((key) => !keys.has(key))) {
    throw httpErr(400, 'Template body must use at least one defined {{field_key}} placeholder');
  }
  return { code, name, description: description || null, body: content, fields };
}

function validateData(fields, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw httpErr(400, 'Document data must be an object');
  const allowed = new Set(fields.map((field) => field.key));
  if (Object.keys(value).some((key) => !allowed.has(key))) throw httpErr(400, 'Document contains unknown template fields');
  const data = {};
  for (const field of fields) {
    const raw = value[field.key];
    if (raw === undefined || raw === null || raw === '') {
      if (field.required) throw httpErr(400, `${field.label} is required`);
      data[field.key] = '';
      continue;
    }
    if (field.type === 'number') {
      const number = Number(raw);
      if (!Number.isFinite(number)) throw httpErr(400, `${field.label} must be a valid number`);
      data[field.key] = number;
    } else {
      const text = String(raw).trim();
      if (field.type === 'date') {
        const parsed = Date.parse(`${text}T00:00:00Z`);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || !Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== text) {
          throw httpErr(400, `${field.label} must be a valid YYYY-MM-DD date`);
        }
      }
      if (field.type === 'select' && !field.options.includes(text)) throw httpErr(400, `Choose a valid ${field.label}`);
      if (['text', 'textarea'].includes(field.type) && text.length > field.max_length) throw httpErr(400, `${field.label} is too long`);
      data[field.key] = text;
    }
  }
  return data;
}

function parseJson(value, label) {
  try { return JSON.parse(value); } catch { throw httpErr(500, `Stored ${label} is invalid`); }
}

function templateResponse(row) {
  return { ...row, fields: parseJson(row.fields_json, 'template fields') };
}

function documentVersionContent(templateBody, fields, data, templateVersion) {
  const snapshot = { template_version: templateVersion, body: templateBody, fields, data };
  const content = JSON.stringify(snapshot);
  return {
    snapshot,
    content,
    sha256: crypto.createHash('sha256').update(content).digest('hex'),
  };
}

async function writeDocumentEvent(departmentId, documentId, actorId, eventType, fromStatus, toStatus, note, timestamp) {
  await db.prepare(`INSERT INTO clerical_document_events
    (department_id,document_id,actor_id,event_type,from_status,to_status,note,created_at)
    VALUES (?,?,?,?,?,?,?,?)`).run(departmentId, documentId, actorId, eventType, fromStatus, toStatus, note || null, timestamp);
}

async function documentForRequest(req, res) {
  const row = await db.prepare('SELECT * FROM clerical_documents WHERE id=?').get(req.params.id);
  if (!row) { res.status(404).json({ error: 'Document not found' }); return null; }
  if (!canReadDocument(req.user, row)) { res.status(403).json({ error: 'No access to this document' }); return null; }
  return row;
}

async function documentDetails(row) {
  const version = await db.prepare('SELECT * FROM clerical_document_versions WHERE document_id=? AND version=?')
    .get(row.id, row.current_version);
  if (!version) throw httpErr(500, 'Current document version is missing');
  const snapshot = documentVersionContent(
    version.template_snapshot,
    parseJson(version.fields_snapshot, 'document fields'),
    parseJson(version.data_json, 'document data'),
    Number(version.template_version),
  );
  if (snapshot.sha256 !== version.content_sha256) throw httpErr(500, 'Document version failed integrity verification');
  const events = await db.prepare(`SELECT e.*, u.full_name AS actor_name
    FROM clerical_document_events e JOIN users u ON u.id=e.actor_id
    WHERE e.document_id=? ORDER BY e.id`).all(row.id);
  return {
    ...row,
    version: {
      version: version.version,
      template_version: version.template_version,
      template_body: version.template_snapshot,
      fields: snapshot.snapshot.fields,
      data: snapshot.snapshot.data,
      content_sha256: version.content_sha256,
      pdf_sha256: version.pdf_sha256,
      pdf_size: version.pdf_size,
      has_pdf: Boolean(version.pdf_object_key),
    },
    events,
  };
}

r.get('/clerical/templates', auth, async (req, res) => {
  const dept = await clericalDepartment();
  if (!dept) return res.status(404).json({ error: 'Clerical department is not active' });
  if (!canAccessDept(req.user, dept.id)) return res.status(403).json({ error: 'No access to Clerical templates' });
  const activeOnly = isClericalManager(req.user, dept.id) ? '' : 'AND active=1';
  const rows = await db.prepare(`SELECT * FROM clerical_templates WHERE department_id=? ${activeOnly} ORDER BY id DESC`)
    .all(dept.id);
  res.json({ department_id: dept.id, rows: rows.map(templateResponse) });
});

r.post('/clerical/templates', auth, async (req, res) => {
  const dept = await clericalDepartment();
  if (!dept) return res.status(404).json({ error: 'Clerical department is not active' });
  if (!isClericalManager(req.user, dept.id)) return res.status(403).json({ error: 'Only Clerical supervisors, head or owner can manage templates' });
  const input = validateTemplate(req.body || {});
  const timestamp = now();
  try {
    let templateId;
    await db.transaction(async () => {
      const info = await db.prepare(`INSERT INTO clerical_templates
        (department_id,code,name,description,body,fields_json,version,active,created_by,created_at,updated_at)
        VALUES (?,?,?,?,?,?,1,1,?,?,?)`)
        .run(dept.id, input.code, input.name, input.description, input.body, JSON.stringify(input.fields), req.user.id, timestamp, timestamp);
      templateId = info.lastInsertRowid;
      await audit(req.user.id, 'clerical_template_create', 'clerical_template', templateId, { code: input.code });
    })();
    const info = { lastInsertRowid: templateId };
    emitDept(dept.id, 'document:update', { template_id: info.lastInsertRowid });
    res.status(201).json(templateResponse(await db.prepare('SELECT * FROM clerical_templates WHERE id=?').get(info.lastInsertRowid)));
  } catch (error) {
    if (error.code === '23505' || String(error.code || '').startsWith('SQLITE_CONSTRAINT')) {
      return res.status(409).json({ error: 'A template with this code already exists' });
    }
    throw error;
  }
});

r.put('/clerical/templates/:id', auth, async (req, res) => {
  const dept = await clericalDepartment();
  if (!dept) return res.status(404).json({ error: 'Clerical department is not active' });
  if (!isClericalManager(req.user, dept.id)) return res.status(403).json({ error: 'Only Clerical supervisors, head or owner can manage templates' });
  const existing = await db.prepare('SELECT * FROM clerical_templates WHERE id=? AND department_id=?').get(req.params.id, dept.id);
  if (!existing) return res.status(404).json({ error: 'Template not found' });
  if (!Number(existing.active)) return res.status(409).json({ error: 'Archived templates cannot be edited' });
  const input = validateTemplate(req.body || {});
  const timestamp = now();
  try {
    await db.transaction(async () => {
      const changed = await db.prepare(`UPDATE clerical_templates SET code=?,name=?,description=?,body=?,fields_json=?,version=version+1,updated_at=?
        WHERE id=? AND department_id=? AND active=1`)
        .run(input.code, input.name, input.description, input.body, JSON.stringify(input.fields), timestamp, existing.id, dept.id);
      if (changed.changes !== 1) throw httpErr(409, 'Template changed before it could be saved');
      await audit(req.user.id, 'clerical_template_update', 'clerical_template', existing.id, { version: Number(existing.version) + 1 });
    })();
  } catch (error) {
    if (error.code === '23505' || String(error.code || '').startsWith('SQLITE_CONSTRAINT')) {
      return res.status(409).json({ error: 'A template with this code already exists' });
    }
    throw error;
  }
  emitDept(dept.id, 'document:update', { template_id: existing.id });
  res.json(templateResponse(await db.prepare('SELECT * FROM clerical_templates WHERE id=?').get(existing.id)));
});

r.post('/clerical/templates/:id/archive', auth, async (req, res) => {
  const dept = await clericalDepartment();
  if (!dept) return res.status(404).json({ error: 'Clerical department is not active' });
  if (!isClericalManager(req.user, dept.id)) return res.status(403).json({ error: 'Only Clerical supervisors, head or owner can archive templates' });
  const template = await db.prepare('SELECT * FROM clerical_templates WHERE id=? AND department_id=?').get(req.params.id, dept.id);
  if (!template) return res.status(404).json({ error: 'Template not found' });
  if (Number(template.active)) {
    await db.transaction(async () => {
      const changed = await db.prepare('UPDATE clerical_templates SET active=0,updated_at=? WHERE id=? AND active=1')
        .run(now(), template.id);
      if (changed.changes !== 1) throw httpErr(409, 'Template changed before it could be archived');
      await audit(req.user.id, 'clerical_template_archive', 'clerical_template', template.id);
    })();
    emitDept(dept.id, 'document:update', { template_id: template.id });
  }
  res.json({ ok: true, active: false });
});

r.get('/clerical/documents', auth, async (req, res) => {
  const dept = await clericalDepartment();
  if (!dept) return res.status(404).json({ error: 'Clerical department is not active' });
  if (!canAccessDept(req.user, dept.id)) return res.status(403).json({ error: 'No access to Clerical documents' });
  const status = req.query.status ? String(req.query.status) : '';
  if (status && !DOC_STATUSES.has(status)) return res.status(400).json({ error: 'Invalid document status filter' });
  const manager = isClericalManager(req.user, dept.id);
  const clauses = ['department_id=?'];
  const params = [dept.id];
  if (!manager && req.user.role !== 'auditor' && req.user.role !== 'itadmin') {
    clauses.push('created_by=?');
    params.push(req.user.id);
  }
  if (status) { clauses.push('status=?'); params.push(status); }
  const rows = await db.prepare(`SELECT * FROM clerical_documents WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC LIMIT 200`)
    .all(...params);
  res.json({ department_id: dept.id, rows });
});

r.post('/clerical/documents', auth, async (req, res) => {
  const dept = await clericalDepartment();
  if (!dept) return res.status(404).json({ error: 'Clerical department is not active' });
  if (!canAccessDept(req.user, dept.id) || req.user.role === 'auditor') return res.status(403).json({ error: 'Only Clerical staff can create documents' });
  const body = req.body || {};
  const templateId = Number(body.template_id);
  const referenceNo = String(body.reference_no || '').trim();
  const title = String(body.title || '').trim();
  if (!Number.isInteger(templateId) || templateId < 1 || !referenceNo || referenceNo.length > 80 || !title || title.length > 200) {
    return res.status(400).json({ error: 'Choose a template and enter a reference number and title' });
  }
  const template = await db.prepare('SELECT * FROM clerical_templates WHERE id=? AND department_id=? AND active=1').get(templateId, dept.id);
  if (!template) return res.status(404).json({ error: 'Active Clerical template not found' });
  const fields = parseJson(template.fields_json, 'template fields');
  const data = validateData(fields, body.data);
  const timestamp = now();
  const versionContent = documentVersionContent(template.body, fields, data, Number(template.version));
  let documentId;
  try {
    await db.transaction(async () => {
      const doc = await db.prepare(`INSERT INTO clerical_documents
        (department_id,template_id,reference_no,title,status,current_version,created_by,created_at,updated_at)
        VALUES (?,?,?,?,'draft',1,?,?,?)`)
        .run(dept.id, template.id, referenceNo, title, req.user.id, timestamp, timestamp);
      documentId = doc.lastInsertRowid;
      await db.prepare(`INSERT INTO clerical_document_versions
        (document_id,version,template_version,template_snapshot,fields_snapshot,data_json,content_sha256,created_by,created_at)
        VALUES (?,1,?,?,?,?,?,?,?)`)
        .run(documentId, template.version, template.body, JSON.stringify(fields), JSON.stringify(data), versionContent.sha256, req.user.id, timestamp);
      await writeDocumentEvent(dept.id, documentId, req.user.id, 'created', null, 'draft', null, timestamp);
      await audit(req.user.id, 'clerical_document_create', 'clerical_document', documentId, { reference_no: referenceNo });
    })();
  } catch (error) {
    if (error.code === '23505' || String(error.code || '').startsWith('SQLITE_CONSTRAINT')) {
      return res.status(409).json({ error: 'A document with this reference number already exists' });
    }
    throw error;
  }
  emitDept(dept.id, 'document:update', { id: documentId });
  res.status(201).json(await documentDetails(await db.prepare('SELECT * FROM clerical_documents WHERE id=?').get(documentId)));
});

r.get('/clerical/documents/:id', auth, async (req, res) => {
  const row = await documentForRequest(req, res);
  if (!row) return;
  res.json(await documentDetails(row));
});

r.put('/clerical/documents/:id', auth, async (req, res) => {
  const row = await documentForRequest(req, res);
  if (!row) return;
  if (req.user.role === 'auditor' || (!isClericalManager(req.user, row.department_id) && row.created_by !== req.user.id)) {
    return res.status(403).json({ error: 'Only the document creator or a Clerical manager can edit this document' });
  }
  if (!['draft', 'returned'].includes(row.status)) return res.status(409).json({ error: 'Only draft or returned documents can be edited' });
  const current = await db.prepare('SELECT * FROM clerical_document_versions WHERE document_id=? AND version=?').get(row.id, row.current_version);
  if (!current) throw httpErr(500, 'Current document version is missing');
  const fields = parseJson(current.fields_snapshot, 'document fields');
  const data = validateData(fields, (req.body || {}).data);
  const title = String((req.body || {}).title || row.title).trim();
  const referenceNo = String((req.body || {}).reference_no || row.reference_no).trim();
  if (!title || title.length > 200 || !referenceNo || referenceNo.length > 80) return res.status(400).json({ error: 'Enter a valid reference number and title' });
  const timestamp = now();
  const versionNo = Number(row.current_version) + 1;
  const snapshot = documentVersionContent(current.template_snapshot, fields, data, Number(current.template_version));
  try {
    await db.transaction(async () => {
      const changed = await db.prepare(`UPDATE clerical_documents SET reference_no=?,title=?,status='draft',current_version=?,submitted_at=NULL,
        approved_by=NULL,approved_at=NULL,issued_by=NULL,issued_at=NULL,updated_at=? WHERE id=? AND current_version=? AND status IN ('draft','returned')`)
        .run(referenceNo, title, versionNo, timestamp, row.id, row.current_version);
      if (changed.changes !== 1) throw httpErr(409, 'Document changed while you were editing');
      await db.prepare(`INSERT INTO clerical_document_versions
        (document_id,version,template_version,template_snapshot,fields_snapshot,data_json,content_sha256,created_by,created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`)
        .run(row.id, versionNo, current.template_version, current.template_snapshot, current.fields_snapshot, JSON.stringify(data), snapshot.sha256, req.user.id, timestamp);
      await writeDocumentEvent(row.department_id, row.id, req.user.id, 'edited', row.status, 'draft', null, timestamp);
      await audit(req.user.id, 'clerical_document_update', 'clerical_document', row.id, { version: versionNo });
    })();
  } catch (error) {
    if (error.code === '23505' || String(error.code || '').startsWith('SQLITE_CONSTRAINT')) {
      return res.status(409).json({ error: 'A document with this reference number already exists' });
    }
    throw error;
  }
  emitDept(row.department_id, 'document:update', { id: row.id });
  res.json(await documentDetails(await db.prepare('SELECT * FROM clerical_documents WHERE id=?').get(row.id)));
});

r.post('/clerical/documents/:id/pdf', auth, async (req, res) => {
  const row = await documentForRequest(req, res);
  if (!row) return;
  if (req.user.role === 'auditor' || (!isClericalManager(req.user, row.department_id) && row.created_by !== req.user.id)) {
    return res.status(403).json({ error: 'Only the document creator or a Clerical manager can upload its PDF' });
  }
  if (!['draft', 'returned'].includes(row.status)) return res.status(409).json({ error: 'PDF can only be uploaded to a draft or returned document' });
  const match = typeof (req.body || {}).data_url === 'string' && req.body.data_url.match(PDF_DATA_URL);
  if (!match) return res.status(400).json({ error: 'Upload a PDF document' });
  const bytes = Buffer.from(match[1], 'base64');
  if (!bytes.length || bytes.length > MAX_PDF_BYTES || bytes.toString('base64') !== match[1] || bytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
    return res.status(400).json({ error: 'PDF must be valid and no larger than 3 MB' });
  }
  const version = await db.prepare('SELECT * FROM clerical_document_versions WHERE document_id=? AND version=?').get(row.id, row.current_version);
  if (!version) throw httpErr(500, 'Current document version is missing');
  if (version.pdf_object_key) return res.status(409).json({ error: 'A PDF is already attached to this document version' });
  const objectKey = `${row.department_id}/${row.id}/${row.current_version}/${crypto.randomUUID()}.pdf`;
  const pdfHash = crypto.createHash('sha256').update(bytes).digest('hex');
  await privateStorage.upload(objectKey, bytes);
  const timestamp = now();
  try {
    await db.transaction(async () => {
      const current = await db.prepare('SELECT status,current_version FROM clerical_documents WHERE id=?').get(row.id);
      if (!current || !['draft', 'returned'].includes(current.status) || Number(current.current_version) !== Number(row.current_version)) {
        throw httpErr(409, 'Document changed before the PDF could be attached');
      }
      const changed = await db.prepare(`UPDATE clerical_document_versions SET pdf_object_key=?,pdf_sha256=?,pdf_size=?
        WHERE document_id=? AND version=? AND pdf_object_key IS NULL`)
        .run(objectKey, pdfHash, bytes.length, row.id, row.current_version);
      if (changed.changes !== 1) throw httpErr(409, 'A PDF is already attached to this document version');
      await writeDocumentEvent(row.department_id, row.id, req.user.id, 'pdf_uploaded', row.status, row.status, null, timestamp);
      await audit(req.user.id, 'clerical_document_pdf_upload', 'clerical_document', row.id, { version: row.current_version, sha256: pdfHash, size: bytes.length });
    })();
  } catch (error) {
    try { await privateStorage.remove(objectKey); }
    catch (cleanupError) { console.error('Private document PDF cleanup failed', { message: cleanupError.message }); }
    throw error;
  }
  emitDept(row.department_id, 'document:update', { id: row.id });
  res.status(201).json({ ok: true, sha256: pdfHash, size: bytes.length });
});

r.get('/clerical/documents/:id/pdf', auth, async (req, res) => {
  const row = await documentForRequest(req, res);
  if (!row) return;
  const version = await db.prepare('SELECT * FROM clerical_document_versions WHERE document_id=? AND version=?').get(row.id, row.current_version);
  if (!version || !version.pdf_object_key) return res.status(404).json({ error: 'Document PDF not found' });
  const bytes = await privateStorage.download(version.pdf_object_key);
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  if (hash !== version.pdf_sha256 || bytes.length !== Number(version.pdf_size)) throw httpErr(500, 'Stored document PDF failed integrity verification');
  res.set('Cache-Control', 'private, no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Disposition', `attachment; filename="clerical-${row.id}-v${version.version}.pdf"`);
  res.type('application/pdf').send(bytes);
});

r.post('/clerical/documents/:id/submit', auth, async (req, res) => {
  const row = await documentForRequest(req, res);
  if (!row) return;
  if (req.user.role === 'auditor' || (!isClericalManager(req.user, row.department_id) && row.created_by !== req.user.id)) {
    return res.status(403).json({ error: 'Only the document creator or a Clerical manager can submit it' });
  }
  if (!['draft', 'returned'].includes(row.status)) return res.status(409).json({ error: 'Only draft or returned documents can be submitted' });
  const version = await db.prepare('SELECT pdf_object_key,pdf_sha256 FROM clerical_document_versions WHERE document_id=? AND version=?')
    .get(row.id, row.current_version);
  if (!version || !version.pdf_object_key || !version.pdf_sha256) return res.status(400).json({ error: 'Upload the printable PDF before submitting for review' });
  const timestamp = now();
  await db.transaction(async () => {
    const changed = await db.prepare(`UPDATE clerical_documents SET status='review',submitted_at=?,updated_at=?
      WHERE id=? AND current_version=? AND status IN ('draft','returned')`)
      .run(timestamp, timestamp, row.id, row.current_version);
    if (changed.changes !== 1) throw httpErr(409, 'Document changed before submission');
    await writeDocumentEvent(row.department_id, row.id, req.user.id, 'submitted', row.status, 'review', null, timestamp);
    await audit(req.user.id, 'clerical_document_submit', 'clerical_document', row.id, { version: row.current_version });
  })();
  emitDept(row.department_id, 'document:update', { id: row.id });
  res.json(await db.prepare('SELECT * FROM clerical_documents WHERE id=?').get(row.id));
});

r.post('/clerical/documents/:id/decision', auth, async (req, res) => {
  const row = await documentForRequest(req, res);
  if (!row) return;
  if (!isClericalManager(req.user, row.department_id)) return res.status(403).json({ error: 'Only Clerical supervisors, head or owner can review documents' });
  if (row.status !== 'review') return res.status(409).json({ error: 'Only documents awaiting review can be decided' });
  const body = req.body || {};
  const decision = String(body.decision || '').trim();
  const note = String(body.note || '').trim();
  if (!['approved', 'returned'].includes(decision) || note.length > 1000 || (decision === 'returned' && !note)) {
    return res.status(400).json({ error: 'Choose approve or return; a return requires a reason' });
  }
  const timestamp = now();
  await db.transaction(async () => {
    const changed = await db.prepare(`UPDATE clerical_documents SET status=?,approved_by=?,approved_at=?,updated_at=?
      WHERE id=? AND status='review'`)
      .run(decision, decision === 'approved' ? req.user.id : null, decision === 'approved' ? timestamp : null, timestamp, row.id);
    if (changed.changes !== 1) throw httpErr(409, 'Document was updated by another reviewer');
    await writeDocumentEvent(row.department_id, row.id, req.user.id, decision, 'review', decision, note || null, timestamp);
    await audit(req.user.id, `clerical_document_${decision}`, 'clerical_document', row.id, { note: note || null, version: row.current_version });
  })();
  emitDept(row.department_id, 'document:update', { id: row.id });
  res.json(await db.prepare('SELECT * FROM clerical_documents WHERE id=?').get(row.id));
});

r.post('/clerical/documents/:id/issue', auth, async (req, res) => {
  const row = await documentForRequest(req, res);
  if (!row) return;
  if (!isClericalManager(req.user, row.department_id)) return res.status(403).json({ error: 'Only Clerical supervisors, head or owner can issue documents' });
  if (row.status !== 'approved') return res.status(409).json({ error: 'Only approved documents can be issued' });
  const version = await db.prepare('SELECT pdf_object_key,pdf_sha256 FROM clerical_document_versions WHERE document_id=? AND version=?')
    .get(row.id, row.current_version);
  if (!version || !version.pdf_object_key || !version.pdf_sha256) return res.status(409).json({ error: 'Approved document has no verified PDF' });
  const timestamp = now();
  await db.transaction(async () => {
    const changed = await db.prepare(`UPDATE clerical_documents SET status='issued',issued_by=?,issued_at=?,updated_at=?
      WHERE id=? AND status='approved' AND current_version=?`)
      .run(req.user.id, timestamp, timestamp, row.id, row.current_version);
    if (changed.changes !== 1) throw httpErr(409, 'Document changed before issue');
    await writeDocumentEvent(row.department_id, row.id, req.user.id, 'issued', 'approved', 'issued', null, timestamp);
    await audit(req.user.id, 'clerical_document_issue', 'clerical_document', row.id, { version: row.current_version, pdf_sha256: version.pdf_sha256 });
  })();
  emitDept(row.department_id, 'document:update', { id: row.id });
  res.json(await db.prepare('SELECT * FROM clerical_documents WHERE id=?').get(row.id));
});

r.get('/clerical/dispatch', auth, async (req, res) => {
  const dept = await clericalDepartment();
  if (!dept) return res.status(404).json({ error: 'Clerical department is not active' });
  if (!canAccessDept(req.user, dept.id)) return res.status(403).json({ error: 'No access to Clerical dispatch register' });
  const rows = await db.prepare(`SELECT x.*, u.full_name AS assigned_name, c.title AS document_title
    FROM clerical_dispatch x LEFT JOIN users u ON u.id=x.assigned_to
    LEFT JOIN clerical_documents c ON c.id=x.document_id
    WHERE x.department_id=? ORDER BY x.id DESC LIMIT 200`).all(dept.id);
  res.json({ department_id: dept.id, rows });
});

r.post('/clerical/dispatch', auth, async (req, res) => {
  const dept = await clericalDepartment();
  if (!dept) return res.status(404).json({ error: 'Clerical department is not active' });
  if (!canAccessDept(req.user, dept.id) || req.user.role === 'auditor') return res.status(403).json({ error: 'Only Clerical staff can register dispatch entries' });
  const body = req.body || {};
  const direction = String(body.direction || '').trim();
  const referenceNo = String(body.reference_no || '').trim();
  const subject = String(body.subject || '').trim();
  const sender = String(body.sender || '').trim();
  const recipient = String(body.recipient || '').trim();
  const assignedTo = body.assigned_to ? Number(body.assigned_to) : null;
  const documentId = body.document_id ? Number(body.document_id) : null;
  const dueDate = body.due_date ? String(body.due_date).trim() : null;
  if (!['incoming', 'outgoing'].includes(direction) || !referenceNo || referenceNo.length > 80 || !subject || subject.length > 200 || sender.length > 160 || recipient.length > 160) {
    return res.status(400).json({ error: 'Enter valid direction, reference number, subject, sender and recipient' });
  }
  if (dueDate) {
    const parsed = Date.parse(`${dueDate}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || !Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== dueDate) {
      return res.status(400).json({ error: 'Due date must be a valid YYYY-MM-DD date' });
    }
  }
  if (assignedTo !== null) {
    if (!Number.isInteger(assignedTo) || assignedTo < 1 || (!isClericalManager(req.user, dept.id) && assignedTo !== req.user.id)) {
      return res.status(403).json({ error: 'Only a Clerical manager may assign dispatch to another employee' });
    }
    const user = await db.prepare('SELECT id FROM users WHERE id=? AND department_id=? AND active=1').get(assignedTo, dept.id);
    if (!user) return res.status(400).json({ error: 'Assignee must be an active Clerical employee' });
  }
  if (documentId !== null) {
    if (!Number.isInteger(documentId) || documentId < 1) return res.status(400).json({ error: 'Linked document must belong to Clerical' });
    const document = await db.prepare('SELECT id FROM clerical_documents WHERE id=? AND department_id=?').get(documentId, dept.id);
    if (!document) return res.status(400).json({ error: 'Linked document must belong to Clerical' });
  }
  const timestamp = now();
  let dispatchId;
  try {
    await db.transaction(async () => {
      const info = await db.prepare(`INSERT INTO clerical_dispatch
        (department_id,direction,reference_no,subject,sender,recipient,assigned_to,document_id,status,due_date,created_by,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,'registered',?,?,?,?)`)
        .run(dept.id, direction, referenceNo, subject, sender || null, recipient || null, assignedTo, documentId, dueDate, req.user.id, timestamp, timestamp);
      dispatchId = info.lastInsertRowid;
      await audit(req.user.id, 'clerical_dispatch_create', 'clerical_dispatch', dispatchId, { direction, reference_no: referenceNo });
    })();
  } catch (error) {
    if (error.code === '23505' || String(error.code || '').startsWith('SQLITE_CONSTRAINT')) {
      return res.status(409).json({ error: 'A dispatch entry with this reference already exists' });
    }
    throw error;
  }
  emitDept(dept.id, 'dispatch:update', { id: dispatchId });
  res.status(201).json(await db.prepare(`SELECT x.*, u.full_name AS assigned_name FROM clerical_dispatch x
    LEFT JOIN users u ON u.id=x.assigned_to WHERE x.id=?`).get(dispatchId));
});

r.put('/clerical/dispatch/:id', auth, async (req, res) => {
  const dept = await clericalDepartment();
  if (!dept) return res.status(404).json({ error: 'Clerical department is not active' });
  if (!isClericalManager(req.user, dept.id)) return res.status(403).json({ error: 'Only Clerical supervisors, head or owner can update dispatch status' });
  const entry = await db.prepare('SELECT * FROM clerical_dispatch WHERE id=? AND department_id=?').get(req.params.id, dept.id);
  if (!entry) return res.status(404).json({ error: 'Dispatch entry not found' });
  const body = req.body || {};
  const status = String(body.status || entry.status).trim();
  const assignedTo = body.assigned_to === undefined ? entry.assigned_to : (body.assigned_to ? Number(body.assigned_to) : null);
  const dueDate = body.due_date === undefined ? entry.due_date : (body.due_date ? String(body.due_date).trim() : null);
  if (!DISPATCH_STATUSES.has(status)) return res.status(400).json({ error: 'Invalid dispatch status' });
  if (assignedTo !== null) {
    const user = await db.prepare('SELECT id FROM users WHERE id=? AND department_id=? AND active=1').get(assignedTo, dept.id);
    if (!Number.isInteger(assignedTo) || !user) return res.status(400).json({ error: 'Assignee must be an active Clerical employee' });
  }
  if (dueDate) {
    const parsed = Date.parse(`${dueDate}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || !Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== dueDate) {
      return res.status(400).json({ error: 'Due date must be a valid YYYY-MM-DD date' });
    }
  }
  const timestamp = now();
  await db.transaction(async () => {
    const changed = await db.prepare('UPDATE clerical_dispatch SET status=?,assigned_to=?,due_date=?,updated_at=? WHERE id=? AND department_id=?')
      .run(status, assignedTo, dueDate, timestamp, entry.id, dept.id);
    if (changed.changes !== 1) throw httpErr(404, 'Dispatch entry not found');
    await audit(req.user.id, 'clerical_dispatch_update', 'clerical_dispatch', entry.id, { from_status: entry.status, to_status: status });
  })();
  emitDept(dept.id, 'dispatch:update', { id: entry.id });
  res.json(await db.prepare(`SELECT x.*, u.full_name AS assigned_name FROM clerical_dispatch x
    LEFT JOIN users u ON u.id=x.assigned_to WHERE x.id=?`).get(entry.id));
});

module.exports = r;
