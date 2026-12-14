const asyncRouter = require('../async-router');
const { db, now, audit } = require('../db');
const { auth, canAccessDept, canManageDept } = require('../auth');
const { emitDept } = require('../realtime');
const { todayLocal } = require('../time');
const { departmentForModule } = require('../department-modules');

const r = asyncRouter();
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const DOC_TYPES = new Set(['voucher', 'invoice', 'receipt', 'journal']);
const DOC_STATUSES = new Set(['draft', 'review', 'approved', 'returned', 'posted']);
const ACCOUNT_TYPES = new Set(['asset', 'liability', 'equity', 'income', 'expense']);
const MAX_MINOR = Number.MAX_SAFE_INTEGER;

async function accountsDept(req, res, { write = false, manager = false } = {}) {
  const department = await departmentForModule({
    key: 'accounts',
    requestedDepartmentId: req.query.dept ?? (req.body || {}).department_id,
    userDepartmentId: req.user.department_id,
    fallbackCode: 'ACC',
  });
  if (!department) {
    res.status(404).json({ error: 'Accounts module is not enabled for this department', code: 'department_module_disabled' });
    return null;
  }
  if (!canAccessDept(req.user, department.id)) { res.status(403).json({ error: 'No access to Accounts' }); return null; }
  if (req.user.role === 'itadmin') { res.status(403).json({ error: 'IT administrators do not have access to payroll or finance records' }); return null; }
  if (write && req.user.role === 'auditor') { res.status(403).json({ error: 'Auditors have read-only access' }); return null; }
  if (manager && !canManageDept(req.user, department.id)) { res.status(403).json({ error: 'Only an Accounts supervisor, head or owner may perform this action' }); return null; }
  return department;
}

function isConflict(error) {
  return error.code === '23505' || String(error.code || '').startsWith('SQLITE_CONSTRAINT');
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

function monthRange(month) {
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw httpErr(400, 'Month must be YYYY-MM');
  const year = Number(month.slice(0, 4));
  const monthNumber = Number(month.slice(5, 7));
  const start = `${month}-01`;
  const end = new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10);
  return { start, end };
}

function moneyMinor(value, fieldName = 'Amount') {
  const text = typeof value === 'number' ? String(value) : String(value ?? '').trim();
  if (!/^(?:0|[1-9]\d{0,11})(?:\.\d{1,2})?$/.test(text)) throw httpErr(400, `${fieldName} must be a non-negative amount with up to 2 decimals`);
  const [whole, fraction = ''] = text.split('.');
  const amount = Number(whole) * 100 + Number((fraction + '00').slice(0, 2));
  if (!Number.isSafeInteger(amount) || amount > MAX_MINOR) throw httpErr(400, `${fieldName} is too large`);
  return amount;
}

async function accountById(id, deptId, { active = true } = {}) {
  if (!Number.isInteger(Number(id)) || Number(id) < 1) return null;
  return db.prepare(`SELECT * FROM chart_of_accounts WHERE id=? AND department_id=? ${active ? 'AND active=1' : ''}`).get(Number(id), deptId);
}

async function validateLines(lines, deptId) {
  if (!Array.isArray(lines) || lines.length < 2 || lines.length > 100) throw httpErr(400, 'Documents need between 2 and 100 lines');
  const result = [];
  let debits = 0;
  let credits = 0;
  for (const [index, raw] of lines.entries()) {
    const accountId = Number(raw && raw.account_id);
    const account = await accountById(accountId, deptId);
    if (!account) throw httpErr(400, `Line ${index + 1} needs an active Accounts chart entry`);
    const debit = moneyMinor(raw.debit_amount || '0', `Line ${index + 1} debit`);
    const credit = moneyMinor(raw.credit_amount || '0', `Line ${index + 1} credit`);
    if ((debit > 0) === (credit > 0)) throw httpErr(400, `Line ${index + 1} must have either a debit or a credit`);
    debits += debit;
    credits += credit;
    if (!Number.isSafeInteger(debits) || !Number.isSafeInteger(credits)) throw httpErr(400, 'Document total is too large');
    const description = String(raw.description || '').trim();
    if (description.length > 240) throw httpErr(400, `Line ${index + 1} description is too long`);
    result.push({ account_id: account.id, description: description || null, debit_minor: debit, credit_minor: credit });
  }
  return { lines: result, debits, credits };
}

async function insertLines(documentId, lines, timestamp) {
  for (const [index, line] of lines.entries()) {
    await db.prepare(`INSERT INTO accounting_document_lines
      (document_id,line_no,account_id,description,debit_minor,credit_minor,created_at)
      VALUES (?,?,?,?,?,?,?)`).run(documentId, index + 1, line.account_id, line.description, line.debit_minor, line.credit_minor, timestamp);
  }
}

async function getPeriod(deptId, date, actorId) {
  const { start, end } = monthRange(date.slice(0, 7));
  await db.prepare(`INSERT INTO accounting_periods (department_id,starts_on,ends_on,status,created_by,created_at)
    VALUES (?,?,?,'open',?,?) ON CONFLICT(department_id,starts_on,ends_on) DO NOTHING`)
    .run(deptId, start, end, actorId, now());
  return db.prepare('SELECT * FROM accounting_periods WHERE department_id=? AND starts_on=? AND ends_on=?').get(deptId, start, end);
}

async function documentDetails(row) {
  const lines = await db.prepare(`SELECT l.*, a.code AS account_code, a.name AS account_name, a.account_type
    FROM accounting_document_lines l JOIN chart_of_accounts a ON a.id=l.account_id
    WHERE l.document_id=? ORDER BY l.line_no`).all(row.id);
  const reversal = await db.prepare('SELECT id FROM accounting_documents WHERE reversal_of=?').get(row.id);
  const totals = lines.reduce((sum, line) => ({
    debits: sum.debits + Number(line.debit_minor),
    credits: sum.credits + Number(line.credit_minor),
  }), { debits: 0, credits: 0 });
  return { ...row, reversed_by: reversal ? reversal.id : null, lines, totals };
}

async function documentForRequest(req, res, deptId) {
  const row = await db.prepare('SELECT * FROM accounting_documents WHERE id=? AND department_id=?').get(req.params.id, deptId);
  if (!row) { res.status(404).json({ error: 'Accounting document not found' }); return null; }
  return row;
}

async function absenceSummary(start, end) {
  const rows = await db.prepare(`SELECT u.id AS employee_id, u.full_name AS employee_name, u.department_id AS employee_department_id,
      d.name AS department_name, sr.shift_date, a.clock_in_at,
      CASE WHEN sr.shift_date IS NOT NULL AND EXISTS (
        SELECT 1 FROM leave_requests l WHERE l.user_id=u.id AND l.status='approved'
          AND l.starts_on<=sr.shift_date AND l.ends_on>=sr.shift_date
      ) THEN 1 ELSE 0 END AS approved_leave
    FROM users u JOIN departments d ON d.id=u.department_id AND d.active=1
    LEFT JOIN shift_roster sr ON sr.user_id=u.id AND sr.shift_date BETWEEN ? AND ?
    LEFT JOIN attendance a ON a.user_id=u.id AND a.attendance_date=sr.shift_date
    WHERE u.active=1 AND u.department_id IS NOT NULL
    ORDER BY d.name,u.full_name,sr.shift_date`).all(start, end);
  const summary = new Map();
  const completedThrough = todayLocal();
  for (const row of rows) {
    let item = summary.get(Number(row.employee_id));
    if (!item) {
      item = {
        employee_id: Number(row.employee_id),
        employee_name: row.employee_name,
        employee_department_id: Number(row.employee_department_id),
        department_name: row.department_name,
        scheduled_days: 0,
        present_days: 0,
        absence_days: 0,
        approved_leave_days: 0,
      };
      summary.set(item.employee_id, item);
    }
    if (!row.shift_date || row.shift_date >= completedThrough) continue;
    const present = Boolean(row.clock_in_at);
    const approvedLeave = Boolean(Number(row.approved_leave));
    if (present) {
      item.scheduled_days += 1;
      item.present_days += 1;
    } else if (approvedLeave) {
      item.approved_leave_days += 1;
    } else {
      item.scheduled_days += 1;
      item.absence_days += 1;
    }
  }
  return [...summary.values()];
}

async function payrollRunDetails(run) {
  const period = await db.prepare('SELECT starts_on,ends_on FROM accounting_periods WHERE id=?').get(run.period_id);
  const items = await db.prepare(`SELECT * FROM payroll_run_items WHERE run_id=?
    ORDER BY employee_department_id,employee_name`).all(run.id);
  const totals = items.reduce((sum, item) => ({
    salary_minor: sum.salary_minor + Number(item.monthly_salary_minor),
    allowance_minor: sum.allowance_minor + Number(item.allowance_minor),
    deduction_minor: sum.deduction_minor + Number(item.deduction_minor),
    net_minor: sum.net_minor + Number(item.net_minor),
    absence_days: sum.absence_days + Number(item.absence_days),
  }), { salary_minor: 0, allowance_minor: 0, deduction_minor: 0, net_minor: 0, absence_days: 0 });
  return { ...run, pay_month: period.starts_on.slice(0, 7), items, totals };
}

r.get('/accounts/chart', auth, async (req, res) => {
  const dept = await accountsDept(req, res);
  if (!dept) return;
  const rows = await db.prepare('SELECT * FROM chart_of_accounts WHERE department_id=? ORDER BY code').all(dept.id);
  res.json({ rows });
});

r.post('/accounts/chart', auth, async (req, res) => {
  const dept = await accountsDept(req, res, { write: true, manager: true });
  if (!dept) return;
  const body = req.body || {};
  const code = String(body.code || '').trim().toUpperCase();
  const name = String(body.name || '').trim();
  const accountType = String(body.account_type || '').trim();
  if (!/^[A-Z0-9][A-Z0-9._-]{1,39}$/.test(code) || !name || name.length > 120 || !ACCOUNT_TYPES.has(accountType)) {
    return res.status(400).json({ error: 'Enter a valid code, name and account type' });
  }
  const timestamp = now();
  try {
    let accountId;
    await db.transaction(async () => {
      const info = await db.prepare(`INSERT INTO chart_of_accounts
        (department_id,code,name,account_type,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?)`)
        .run(dept.id, code, name, accountType, req.user.id, timestamp, timestamp);
      accountId = info.lastInsertRowid;
      await audit(req.user.id, 'accounts_chart_create', 'chart_of_account', accountId, { code, account_type: accountType });
    })();
    emitDept(dept.id, 'accounts:update', { type: 'chart', id: accountId });
    res.status(201).json(await db.prepare('SELECT * FROM chart_of_accounts WHERE id=?').get(accountId));
  } catch (error) {
    if (isConflict(error)) return res.status(409).json({ error: 'An account with this code already exists' });
    throw error;
  }
});

r.put('/accounts/chart/:id', auth, async (req, res) => {
  const dept = await accountsDept(req, res, { write: true, manager: true });
  if (!dept) return;
  const account = await db.prepare('SELECT * FROM chart_of_accounts WHERE id=? AND department_id=?').get(req.params.id, dept.id);
  if (!account) return res.status(404).json({ error: 'Chart account not found' });
  const body = req.body || {};
  const name = String(body.name || '').trim();
  const active = body.active === undefined ? Number(account.active) : (body.active ? 1 : 0);
  if (!name || name.length > 120) return res.status(400).json({ error: 'Enter an account name up to 120 characters' });
  if (!active && Number(account.active)) {
    const used = await db.prepare(`SELECT 1 FROM accounting_document_lines l
      JOIN accounting_documents d ON d.id=l.document_id WHERE l.account_id=? AND d.status='posted' LIMIT 1`).get(account.id);
    if (used) return res.status(409).json({ error: 'Accounts used by posted documents cannot be archived' });
  }
  await db.transaction(async () => {
    await db.prepare('UPDATE chart_of_accounts SET name=?,active=?,updated_at=? WHERE id=? AND department_id=?')
      .run(name, active, now(), account.id, dept.id);
    await audit(req.user.id, 'accounts_chart_update', 'chart_of_account', account.id, { active: Boolean(active) });
  })();
  emitDept(dept.id, 'accounts:update', { type: 'chart', id: account.id });
  res.json(await db.prepare('SELECT * FROM chart_of_accounts WHERE id=?').get(account.id));
});

r.get('/accounts/periods', auth, async (req, res) => {
  const dept = await accountsDept(req, res);
  if (!dept) return;
  const rows = await db.prepare('SELECT * FROM accounting_periods WHERE department_id=? ORDER BY starts_on DESC LIMIT 60').all(dept.id);
  res.json({ rows });
});

r.post('/accounts/periods/:id/close', auth, async (req, res) => {
  const dept = await accountsDept(req, res, { write: true, manager: true });
  if (!dept) return;
  const period = await db.prepare('SELECT * FROM accounting_periods WHERE id=? AND department_id=?').get(req.params.id, dept.id);
  if (!period) return res.status(404).json({ error: 'Accounting period not found' });
  if (period.status === 'closed') return res.status(409).json({ error: 'Accounting period is already closed' });
  await db.transaction(async () => {
    const openDocuments = await db.prepare(`SELECT 1 FROM accounting_documents
      WHERE department_id=? AND period_id=? AND status<>'posted' LIMIT 1`).get(dept.id, period.id);
    const openPayroll = await db.prepare(`SELECT 1 FROM payroll_runs
      WHERE department_id=? AND period_id=? AND status<>'posted' LIMIT 1`).get(dept.id, period.id);
    if (openDocuments || openPayroll) throw httpErr(409, 'Post or resolve every document and payroll run before closing the period');
    const changed = await db.prepare(`UPDATE accounting_periods SET status='closed',closed_by=?,closed_at=?
      WHERE id=? AND department_id=? AND status='open'`).run(req.user.id, now(), period.id, dept.id);
    if (changed.changes !== 1) throw httpErr(409, 'Accounting period changed before it could be closed');
    await audit(req.user.id, 'accounts_period_close', 'accounting_period', period.id);
  })();
  emitDept(dept.id, 'accounts:update', { type: 'period', id: period.id });
  res.json({ ok: true, status: 'closed' });
});

r.get('/accounts/documents', auth, async (req, res) => {
  const dept = await accountsDept(req, res);
  if (!dept) return;
  const status = req.query.status ? String(req.query.status) : '';
  const docType = req.query.type ? String(req.query.type) : '';
  if (status && !DOC_STATUSES.has(status)) return res.status(400).json({ error: 'Invalid accounting document status' });
  if (docType && !DOC_TYPES.has(docType)) return res.status(400).json({ error: 'Invalid accounting document type' });
  const clauses = ['d.department_id=?', "d.doc_type<>'payroll'"];
  const params = [dept.id];
  if (status) { clauses.push('d.status=?'); params.push(status); }
  if (docType) { clauses.push('d.doc_type=?'); params.push(docType); }
  const rows = await db.prepare(`SELECT d.*,p.starts_on,p.ends_on,u.full_name AS creator_name
    FROM accounting_documents d JOIN accounting_periods p ON p.id=d.period_id
    JOIN users u ON u.id=d.created_by
    WHERE ${clauses.join(' AND ')} ORDER BY d.document_date DESC,d.id DESC LIMIT 200`).all(...params);
  res.json({ rows });
});

r.post('/accounts/documents', auth, async (req, res) => {
  const dept = await accountsDept(req, res, { write: true });
  if (!dept) return;
  const body = req.body || {};
  const type = String(body.doc_type || '').trim();
  const referenceNo = String(body.reference_no || '').trim();
  const documentDate = String(body.document_date || '').trim();
  const dueDate = body.due_date ? String(body.due_date).trim() : null;
  const counterparty = String(body.counterparty || '').trim();
  const memo = String(body.memo || '').trim();
  if (!DOC_TYPES.has(type) || !referenceNo || referenceNo.length > 80 || !validDate(documentDate)
      || (dueDate && (!validDate(dueDate) || dueDate < documentDate))
      || counterparty.length > 160 || memo.length > 2000) {
    return res.status(400).json({ error: 'Enter a valid type, reference, date and document details' });
  }
  const parsed = await validateLines(body.lines, dept.id);
  const timestamp = now();
  try {
    let documentId;
    await db.transaction(async () => {
      const period = await getPeriod(dept.id, documentDate, req.user.id);
      if (period.status !== 'open') throw httpErr(409, 'Accounting period is closed');
      const info = await db.prepare(`INSERT INTO accounting_documents
        (department_id,period_id,doc_type,reference_no,document_date,due_date,counterparty,memo,status,created_by,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,'draft',?,?,?)`)
        .run(dept.id, period.id, type, referenceNo, documentDate, dueDate, counterparty || null, memo || null, req.user.id, timestamp, timestamp);
      documentId = info.lastInsertRowid;
      await insertLines(documentId, parsed.lines, timestamp);
      await audit(req.user.id, 'accounts_document_create', 'accounting_document', documentId, { doc_type: type, reference_no: referenceNo });
    })();
    emitDept(dept.id, 'accounts:update', { type: 'document', id: documentId });
    res.status(201).json(await documentDetails(await db.prepare('SELECT * FROM accounting_documents WHERE id=?').get(documentId)));
  } catch (error) {
    if (isConflict(error)) return res.status(409).json({ error: 'An accounting document already uses this reference' });
    throw error;
  }
});

r.get('/accounts/documents/:id', auth, async (req, res) => {
  const dept = await accountsDept(req, res);
  if (!dept) return;
  const row = await documentForRequest(req, res, dept.id);
  if (!row) return;
  res.json(await documentDetails(row));
});

r.put('/accounts/documents/:id', auth, async (req, res) => {
  const dept = await accountsDept(req, res, { write: true });
  if (!dept) return;
  const row = await documentForRequest(req, res, dept.id);
  if (!row) return;
  if (!['draft', 'returned'].includes(row.status)) return res.status(409).json({ error: 'Only draft or returned documents can be edited' });
  if (row.created_by !== req.user.id && !canManageDept(req.user, dept.id)) return res.status(403).json({ error: 'Only the creator or an Accounts manager can edit this document' });
  const body = req.body || {};
  const documentDate = String(body.document_date || row.document_date).trim();
  const dueDate = body.due_date === undefined ? row.due_date : (body.due_date ? String(body.due_date).trim() : null);
  const counterparty = body.counterparty === undefined ? (row.counterparty || '') : String(body.counterparty).trim();
  const memo = body.memo === undefined ? (row.memo || '') : String(body.memo).trim();
  if (!validDate(documentDate) || (dueDate && (!validDate(dueDate) || dueDate < documentDate)) || counterparty.length > 160 || memo.length > 2000) {
    return res.status(400).json({ error: 'Enter valid document details' });
  }
  const parsed = await validateLines(body.lines, dept.id);
  const timestamp = now();
  await db.transaction(async () => {
    const period = await getPeriod(dept.id, documentDate, req.user.id);
    if (period.status !== 'open') throw httpErr(409, 'Accounting period is closed');
    if (Number(period.id) !== Number(row.period_id)) throw httpErr(409, 'Document date cannot be moved to another accounting period');
    const changed = await db.prepare(`UPDATE accounting_documents SET document_date=?,due_date=?,counterparty=?,memo=?,status='draft',
      submitted_at=NULL,approved_by=NULL,approved_at=NULL,updated_at=? WHERE id=? AND department_id=? AND status IN ('draft','returned')`)
      .run(documentDate, dueDate, counterparty || null, memo || null, timestamp, row.id, dept.id);
    if (changed.changes !== 1) throw httpErr(409, 'Document changed while you were editing');
    await db.prepare('DELETE FROM accounting_document_lines WHERE document_id=?').run(row.id);
    await insertLines(row.id, parsed.lines, timestamp);
    await audit(req.user.id, 'accounts_document_update', 'accounting_document', row.id, { reference_no: row.reference_no });
  })();
  emitDept(dept.id, 'accounts:update', { type: 'document', id: row.id });
  res.json(await documentDetails(await db.prepare('SELECT * FROM accounting_documents WHERE id=?').get(row.id)));
});

r.post('/accounts/documents/:id/submit', auth, async (req, res) => {
  const dept = await accountsDept(req, res, { write: true });
  if (!dept) return;
  const row = await documentForRequest(req, res, dept.id);
  if (!row) return;
  if (row.created_by !== req.user.id && !canManageDept(req.user, dept.id)) return res.status(403).json({ error: 'Only the creator or an Accounts manager can submit this document' });
  if (!['draft', 'returned'].includes(row.status)) return res.status(409).json({ error: 'Only draft or returned documents can be submitted' });
  const totals = await db.prepare(`SELECT COUNT(*) AS line_count,COALESCE(SUM(debit_minor),0) AS debits,
      COALESCE(SUM(credit_minor),0) AS credits FROM accounting_document_lines WHERE document_id=?`).get(row.id);
  if (Number(totals.line_count) < 2 || Number(totals.debits) <= 0 || Number(totals.debits) !== Number(totals.credits)) {
    return res.status(400).json({ error: 'A document needs at least two lines with equal non-zero debits and credits' });
  }
  const timestamp = now();
  await db.transaction(async () => {
    const period = await db.prepare('SELECT status FROM accounting_periods WHERE id=? AND department_id=?').get(row.period_id, dept.id);
    if (!period || period.status !== 'open') throw httpErr(409, 'Accounting period is closed');
    const changed = await db.prepare(`UPDATE accounting_documents SET status='review',submitted_at=?,updated_at=?
      WHERE id=? AND status IN ('draft','returned')`).run(timestamp, timestamp, row.id);
    if (changed.changes !== 1) throw httpErr(409, 'Document changed before submission');
    await audit(req.user.id, 'accounts_document_submit', 'accounting_document', row.id);
  })();
  emitDept(dept.id, 'accounts:update', { type: 'document', id: row.id });
  res.json(await db.prepare('SELECT * FROM accounting_documents WHERE id=?').get(row.id));
});

r.post('/accounts/documents/:id/decision', auth, async (req, res) => {
  const dept = await accountsDept(req, res, { write: true, manager: true });
  if (!dept) return;
  const row = await documentForRequest(req, res, dept.id);
  if (!row) return;
  if (row.status !== 'review') return res.status(409).json({ error: 'Only documents awaiting review can be decided' });
  if (row.created_by === req.user.id) return res.status(403).json({ error: 'The document creator cannot approve their own document' });
  const body = req.body || {};
  const decision = String(body.decision || '').trim();
  const note = String(body.note || '').trim();
  if (!['approved', 'returned'].includes(decision) || note.length > 1000 || (decision === 'returned' && !note)) {
    return res.status(400).json({ error: 'Choose approve or return; a return requires a reason' });
  }
  const timestamp = now();
  await db.transaction(async () => {
    const changed = await db.prepare(`UPDATE accounting_documents SET status=?,approved_by=?,approved_at=?,updated_at=?
      WHERE id=? AND department_id=? AND status='review'`)
      .run(decision, decision === 'approved' ? req.user.id : null, decision === 'approved' ? timestamp : null, timestamp, row.id, dept.id);
    if (changed.changes !== 1) throw httpErr(409, 'Document was updated by another reviewer');
    await audit(req.user.id, `accounts_document_${decision}`, 'accounting_document', row.id, { note: note || null });
  })();
  emitDept(dept.id, 'accounts:update', { type: 'document', id: row.id });
  res.json(await db.prepare('SELECT * FROM accounting_documents WHERE id=?').get(row.id));
});

r.post('/accounts/documents/:id/post', auth, async (req, res) => {
  const dept = await accountsDept(req, res, { write: true, manager: true });
  if (!dept) return;
  const row = await documentForRequest(req, res, dept.id);
  if (!row) return;
  if (row.status !== 'approved') return res.status(409).json({ error: 'Only approved documents can be posted' });
  const timestamp = now();
  await db.transaction(async () => {
    const period = await db.prepare('SELECT status FROM accounting_periods WHERE id=? AND department_id=?').get(row.period_id, dept.id);
    if (!period || period.status !== 'open') throw httpErr(409, 'Accounting period is closed');
    const totals = await db.prepare(`SELECT COUNT(*) AS line_count,COALESCE(SUM(debit_minor),0) AS debits,
      COALESCE(SUM(credit_minor),0) AS credits FROM accounting_document_lines WHERE document_id=?`).get(row.id);
    if (Number(totals.line_count) < 2 || Number(totals.debits) <= 0 || Number(totals.debits) !== Number(totals.credits)) {
      throw httpErr(409, 'Document is no longer balanced and cannot be posted');
    }
    const changed = await db.prepare(`UPDATE accounting_documents SET status='posted',posted_by=?,posted_at=?,updated_at=?
      WHERE id=? AND department_id=? AND status='approved'`).run(req.user.id, timestamp, timestamp, row.id, dept.id);
    if (changed.changes !== 1) throw httpErr(409, 'Document changed before posting');
    await audit(req.user.id, 'accounts_document_post', 'accounting_document', row.id, { reference_no: row.reference_no });
  })();
  emitDept(dept.id, 'accounts:update', { type: 'document', id: row.id });
  res.json(await db.prepare('SELECT * FROM accounting_documents WHERE id=?').get(row.id));
});

r.post('/accounts/documents/:id/reverse', auth, async (req, res) => {
  const dept = await accountsDept(req, res, { write: true, manager: true });
  if (!dept) return;
  const original = await documentForRequest(req, res, dept.id);
  if (!original) return;
  if (original.status !== 'posted' || original.reversal_of) return res.status(409).json({ error: 'Only an unreversed posted document can be reversed' });
  const body = req.body || {};
  const referenceNo = String(body.reference_no || '').trim();
  const documentDate = String(body.document_date || todayLocal()).trim();
  if (!referenceNo || referenceNo.length > 80 || !validDate(documentDate)) return res.status(400).json({ error: 'Enter a unique reversal reference and valid date' });
  const originalLines = await db.prepare('SELECT * FROM accounting_document_lines WHERE document_id=? ORDER BY line_no').all(original.id);
  const timestamp = now();
  try {
    let reversalId;
    await db.transaction(async () => {
      const period = await getPeriod(dept.id, documentDate, req.user.id);
      if (period.status !== 'open') throw httpErr(409, 'Reversal date is in a closed period');
      const existing = await db.prepare('SELECT id FROM accounting_documents WHERE reversal_of=?').get(original.id);
      if (existing) throw httpErr(409, 'Document has already been reversed');
      const info = await db.prepare(`INSERT INTO accounting_documents
        (department_id,period_id,doc_type,reference_no,document_date,counterparty,memo,status,reversal_of,created_by,created_at,updated_at)
        VALUES (?,?, 'journal', ?,?,?,?,'draft',?,?,?,?)`)
        .run(dept.id, period.id, referenceNo, documentDate, original.counterparty, `Reversal of ${original.reference_no}`, original.id, req.user.id, timestamp, timestamp);
      reversalId = info.lastInsertRowid;
      await insertLines(reversalId, originalLines.map((line) => ({
        account_id: line.account_id,
        description: `Reversal: ${line.description || original.reference_no}`,
        debit_minor: Number(line.credit_minor),
        credit_minor: Number(line.debit_minor),
      })), timestamp);
      await audit(req.user.id, 'accounts_document_reverse', 'accounting_document', original.id, { reversal_id: reversalId, reference_no: referenceNo });
    })();
    emitDept(dept.id, 'accounts:update', { type: 'document', id: reversalId });
    res.status(201).json(await documentDetails(await db.prepare('SELECT * FROM accounting_documents WHERE id=?').get(reversalId)));
  } catch (error) {
    if (isConflict(error)) return res.status(409).json({ error: 'A document already uses that reversal reference' });
    throw error;
  }
});

r.get('/accounts/trial-balance', auth, async (req, res) => {
  const dept = await accountsDept(req, res);
  if (!dept) return;
  const from = String(req.query.from || '').trim();
  const to = String(req.query.to || '').trim();
  if (!validDate(from) || !validDate(to) || from > to) return res.status(400).json({ error: 'Enter a valid date range' });
  const rows = await db.prepare(`SELECT a.id AS account_id,a.code,a.name,a.account_type,
      COALESCE(SUM(l.debit_minor),0) AS debit_minor,COALESCE(SUM(l.credit_minor),0) AS credit_minor
    FROM chart_of_accounts a
    LEFT JOIN accounting_documents d ON d.department_id=a.department_id
      AND d.status='posted' AND d.document_date BETWEEN ? AND ?
    LEFT JOIN accounting_document_lines l ON l.document_id=d.id AND l.account_id=a.id
    WHERE a.department_id=? GROUP BY a.id,a.code,a.name,a.account_type ORDER BY a.code`)
    .all(from, to, dept.id);
  const accounts = rows.map((row) => ({
    ...row,
    debit_minor: Number(row.debit_minor),
    credit_minor: Number(row.credit_minor),
  }));
  const totals = accounts.reduce((sum, account) => ({
    debit_minor: sum.debit_minor + account.debit_minor,
    credit_minor: sum.credit_minor + account.credit_minor,
  }), { debit_minor: 0, credit_minor: 0 });
  res.json({ from, to, rows: accounts, totals, balanced: totals.debit_minor === totals.credit_minor });
});

r.get('/accounts/payroll/absence-summary', auth, async (req, res) => {
  const dept = await accountsDept(req, res);
  if (!dept) return;
  let range;
  try { range = monthRange(String(req.query.month || '').trim()); }
  catch (error) { return res.status(error.status || 400).json({ error: error.message }); }
  res.json({ month: String(req.query.month), rows: await absenceSummary(range.start, range.end) });
});

r.get('/accounts/payroll/profiles', auth, async (req, res) => {
  const dept = await accountsDept(req, res);
  if (!dept) return;
  const rows = await db.prepare(`SELECT u.id AS employee_id,u.full_name,u.department_id,d.name AS department_name,
      p.monthly_salary_minor,p.active AS profile_active
    FROM users u JOIN departments d ON d.id=u.department_id
    LEFT JOIN payroll_profiles p ON p.user_id=u.id
    WHERE u.active=1 AND d.active=1 ORDER BY d.name,u.full_name`).all();
  res.json({ rows });
});

r.put('/accounts/payroll/profiles/:userId', auth, async (req, res) => {
  const dept = await accountsDept(req, res, { write: true, manager: true });
  if (!dept) return;
  const userId = Number(req.params.userId);
  const user = Number.isInteger(userId) && userId > 0
    ? await db.prepare('SELECT id,department_id,full_name FROM users WHERE id=? AND active=1 AND department_id IS NOT NULL').get(userId)
    : null;
  if (!user) return res.status(404).json({ error: 'Active employee not found' });
  const body = req.body || {};
  const salary = moneyMinor(body.monthly_salary, 'Monthly salary');
  if (!salary) return res.status(400).json({ error: 'Monthly salary must be greater than zero' });
  const timestamp = now();
  await db.transaction(async () => {
    await db.prepare(`INSERT INTO payroll_profiles
      (user_id,monthly_salary_minor,created_by,updated_by,created_at,updated_at)
      VALUES (?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET
      monthly_salary_minor=excluded.monthly_salary_minor,active=1,updated_by=excluded.updated_by,updated_at=excluded.updated_at`)
      .run(user.id, salary, req.user.id, req.user.id, timestamp, timestamp);
    await audit(req.user.id, 'payroll_profile_update', 'payroll_profile', user.id, { employee_department_id: user.department_id });
  })();
  emitDept(dept.id, 'accounts:update', { type: 'payroll_profile', employee_id: user.id });
  res.json({ ok: true, employee_id: user.id, monthly_salary_minor: salary });
});

r.post('/accounts/payroll/profiles/:userId/archive', auth, async (req, res) => {
  const dept = await accountsDept(req, res, { write: true, manager: true });
  if (!dept) return;
  const userId = Number(req.params.userId);
  const profile = Number.isInteger(userId) && userId > 0
    ? await db.prepare('SELECT * FROM payroll_profiles WHERE user_id=? AND active=1').get(userId)
    : null;
  if (!profile) return res.status(404).json({ error: 'Active payroll profile not found' });
  await db.transaction(async () => {
    await db.prepare('UPDATE payroll_profiles SET active=0,updated_by=?,updated_at=? WHERE user_id=? AND active=1')
      .run(req.user.id, now(), userId);
    await audit(req.user.id, 'payroll_profile_archive', 'payroll_profile', profile.id, { employee_id: userId });
  })();
  emitDept(dept.id, 'accounts:update', { type: 'payroll_profile', employee_id: userId });
  res.json({ ok: true });
});

r.get('/accounts/payroll/runs', auth, async (req, res) => {
  const dept = await accountsDept(req, res);
  if (!dept) return;
  const rows = await db.prepare(`SELECT r.*,p.starts_on,p.ends_on,u.full_name AS creator_name,
      COUNT(i.id) AS employee_count,COALESCE(SUM(i.net_minor),0) AS net_minor,
      COALESCE(SUM(i.absence_days),0) AS absence_days
    FROM payroll_runs r JOIN accounting_periods p ON p.id=r.period_id
    JOIN users u ON u.id=r.created_by LEFT JOIN payroll_run_items i ON i.run_id=r.id
    WHERE r.department_id=? GROUP BY r.id,p.starts_on,p.ends_on,u.full_name ORDER BY p.starts_on DESC LIMIT 60`).all(dept.id);
  res.json({ rows });
});

r.post('/accounts/payroll/runs', auth, async (req, res) => {
  const dept = await accountsDept(req, res, { write: true });
  if (!dept) return;
  const body = req.body || {};
  const month = String(body.month || '').trim();
  let range;
  try { range = monthRange(month); }
  catch (error) { return res.status(error.status || 400).json({ error: error.message }); }
  const expense = await accountById(Number(body.expense_account_id), dept.id);
  const payable = await accountById(Number(body.payable_account_id), dept.id);
  const deductions = body.deductions_account_id ? await accountById(Number(body.deductions_account_id), dept.id) : null;
  if (!expense || expense.account_type !== 'expense' || !payable || payable.account_type !== 'liability'
      || (body.deductions_account_id && (!deductions || !['asset','liability'].includes(deductions.account_type)))) {
    return res.status(400).json({ error: 'Choose an active expense account, liability payable account, and optional asset/liability deductions account' });
  }
  const timestamp = now();
  const reference = `PAY-${month.replace('-', '')}`;
  try {
    let runId;
    await db.transaction(async () => {
      const period = await getPeriod(dept.id, range.start, req.user.id);
      if (period.status !== 'open') throw httpErr(409, 'Payroll month is closed');
      const profiles = await db.prepare(`SELECT p.monthly_salary_minor,u.id AS employee_id,u.department_id AS employee_department_id,u.full_name
        FROM payroll_profiles p JOIN users u ON u.id=p.user_id JOIN departments d ON d.id=u.department_id
        WHERE p.active=1 AND u.active=1 AND d.active=1 ORDER BY u.department_id,u.full_name`).all();
      if (!profiles.length) throw httpErr(400, 'Create at least one active payroll profile before starting a payrun');
      const summary = new Map((await absenceSummary(range.start, range.end)).map((item) => [item.employee_id, item]));
      const info = await db.prepare(`INSERT INTO payroll_runs
        (department_id,period_id,reference_no,status,expense_account_id,payable_account_id,deductions_account_id,created_by,created_at,updated_at)
        VALUES (?,?,?,'draft',?,?,?,?,?,?)`)
        .run(dept.id, period.id, reference, expense.id, payable.id, deductions ? deductions.id : null, req.user.id, timestamp, timestamp);
      runId = info.lastInsertRowid;
      for (const profile of profiles) {
        const attendance = summary.get(Number(profile.employee_id)) || {};
        const salary = Number(profile.monthly_salary_minor);
        await db.prepare(`INSERT INTO payroll_run_items
          (run_id,employee_id,employee_department_id,employee_name,monthly_salary_minor,scheduled_days,present_days,absence_days,approved_leave_days,net_minor,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
          .run(runId, profile.employee_id, profile.employee_department_id, profile.full_name, salary,
            attendance.scheduled_days || 0, attendance.present_days || 0, attendance.absence_days || 0,
            attendance.approved_leave_days || 0, salary, timestamp);
      }
      await audit(req.user.id, 'payroll_run_create', 'payroll_run', runId, { month, employee_count: profiles.length });
    })();
    emitDept(dept.id, 'accounts:update', { type: 'payroll_run', id: runId });
    res.status(201).json(await payrollRunDetails(await db.prepare('SELECT * FROM payroll_runs WHERE id=?').get(runId)));
  } catch (error) {
    if (isConflict(error)) return res.status(409).json({ error: 'A payroll run already exists for this month' });
    throw error;
  }
});

r.get('/accounts/payroll/runs/:id', auth, async (req, res) => {
  const dept = await accountsDept(req, res);
  if (!dept) return;
  const run = await db.prepare('SELECT * FROM payroll_runs WHERE id=? AND department_id=?').get(req.params.id, dept.id);
  if (!run) return res.status(404).json({ error: 'Payroll run not found' });
  res.json(await payrollRunDetails(run));
});

r.put('/accounts/payroll/runs/:id/items/:employeeId', auth, async (req, res) => {
  const dept = await accountsDept(req, res, { write: true });
  if (!dept) return;
  const run = await db.prepare('SELECT * FROM payroll_runs WHERE id=? AND department_id=?').get(req.params.id, dept.id);
  if (!run) return res.status(404).json({ error: 'Payroll run not found' });
  if (!['draft', 'returned'].includes(run.status)) return res.status(409).json({ error: 'Only draft or returned payroll runs can be adjusted' });
  if (run.created_by !== req.user.id && !canManageDept(req.user, dept.id)) return res.status(403).json({ error: 'Only the payrun creator or an Accounts manager can adjust this run' });
  const item = await db.prepare('SELECT * FROM payroll_run_items WHERE run_id=? AND employee_id=?').get(run.id, req.params.employeeId);
  if (!item) return res.status(404).json({ error: 'Employee is not included in this payroll run' });
  const body = req.body || {};
  const allowance = moneyMinor(body.allowance_amount === undefined ? String(Number(item.allowance_minor) / 100) : body.allowance_amount, 'Allowance');
  const deduction = moneyMinor(body.deduction_amount === undefined ? String(Number(item.deduction_minor) / 100) : body.deduction_amount, 'Deduction');
  const note = String(body.adjustment_note || '').trim();
  if (note.length > 500) return res.status(400).json({ error: 'Adjustment note is too long' });
  const net = Number(item.monthly_salary_minor) + allowance - deduction;
  if (!Number.isSafeInteger(net) || net < 0) return res.status(400).json({ error: 'Deductions cannot exceed monthly salary plus allowance' });
  await db.transaction(async () => {
    await db.prepare(`UPDATE payroll_run_items SET allowance_minor=?,deduction_minor=?,net_minor=?,adjustment_note=?,updated_at=?
      WHERE run_id=? AND employee_id=?`).run(allowance, deduction, net, note || null, now(), run.id, item.employee_id);
    await audit(req.user.id, 'payroll_run_item_adjust', 'payroll_run', run.id, { employee_id: item.employee_id, allowance_minor: allowance, deduction_minor: deduction });
  })();
  emitDept(dept.id, 'accounts:update', { type: 'payroll_run', id: run.id });
  res.json(await payrollRunDetails(await db.prepare('SELECT * FROM payroll_runs WHERE id=?').get(run.id)));
});

r.post('/accounts/payroll/runs/:id/submit', auth, async (req, res) => {
  const dept = await accountsDept(req, res, { write: true });
  if (!dept) return;
  const run = await db.prepare('SELECT * FROM payroll_runs WHERE id=? AND department_id=?').get(req.params.id, dept.id);
  if (!run) return res.status(404).json({ error: 'Payroll run not found' });
  if (run.created_by !== req.user.id && !canManageDept(req.user, dept.id)) return res.status(403).json({ error: 'Only the payrun creator or an Accounts manager can submit it' });
  if (!['draft', 'returned'].includes(run.status)) return res.status(409).json({ error: 'Only draft or returned payruns can be submitted' });
  const timestamp = now();
  await db.transaction(async () => {
    const period = await db.prepare('SELECT status FROM accounting_periods WHERE id=? AND department_id=?').get(run.period_id, dept.id);
    if (!period || period.status !== 'open') throw httpErr(409, 'Payroll month is closed');
    const changed = await db.prepare(`UPDATE payroll_runs SET status='review',submitted_at=?,updated_at=?
      WHERE id=? AND department_id=? AND status IN ('draft','returned')`).run(timestamp, timestamp, run.id, dept.id);
    if (changed.changes !== 1) throw httpErr(409, 'Payroll run changed before submission');
    await audit(req.user.id, 'payroll_run_submit', 'payroll_run', run.id);
  })();
  emitDept(dept.id, 'accounts:update', { type: 'payroll_run', id: run.id });
  res.json(await payrollRunDetails(await db.prepare('SELECT * FROM payroll_runs WHERE id=?').get(run.id)));
});

r.post('/accounts/payroll/runs/:id/decision', auth, async (req, res) => {
  const dept = await accountsDept(req, res, { write: true, manager: true });
  if (!dept) return;
  const run = await db.prepare('SELECT * FROM payroll_runs WHERE id=? AND department_id=?').get(req.params.id, dept.id);
  if (!run) return res.status(404).json({ error: 'Payroll run not found' });
  if (run.status !== 'review') return res.status(409).json({ error: 'Only payruns awaiting review can be decided' });
  if (run.created_by === req.user.id) return res.status(403).json({ error: 'The payrun creator cannot approve their own payroll' });
  const body = req.body || {};
  const decision = String(body.decision || '').trim();
  const note = String(body.note || '').trim();
  if (!['approved', 'returned'].includes(decision) || note.length > 1000 || (decision === 'returned' && !note)) {
    return res.status(400).json({ error: 'Choose approve or return; a return requires a reason' });
  }
  const timestamp = now();
  await db.transaction(async () => {
    const changed = await db.prepare(`UPDATE payroll_runs SET status=?,approved_by=?,approved_at=?,updated_at=?
      WHERE id=? AND department_id=? AND status='review'`)
      .run(decision, decision === 'approved' ? req.user.id : null, decision === 'approved' ? timestamp : null, timestamp, run.id, dept.id);
    if (changed.changes !== 1) throw httpErr(409, 'Payrun was updated by another reviewer');
    await audit(req.user.id, `payroll_run_${decision}`, 'payroll_run', run.id, { note: note || null });
  })();
  emitDept(dept.id, 'accounts:update', { type: 'payroll_run', id: run.id });
  res.json(await payrollRunDetails(await db.prepare('SELECT * FROM payroll_runs WHERE id=?').get(run.id)));
});

r.post('/accounts/payroll/runs/:id/post', auth, async (req, res) => {
  const dept = await accountsDept(req, res, { write: true, manager: true });
  if (!dept) return;
  const run = await db.prepare('SELECT * FROM payroll_runs WHERE id=? AND department_id=?').get(req.params.id, dept.id);
  if (!run) return res.status(404).json({ error: 'Payroll run not found' });
  if (run.status !== 'approved') return res.status(409).json({ error: 'Only approved payroll runs can be posted' });
  const timestamp = now();
  let ledgerId;
  await db.transaction(async () => {
    const period = await db.prepare('SELECT * FROM accounting_periods WHERE id=? AND department_id=?').get(run.period_id, dept.id);
    if (!period || period.status !== 'open') throw httpErr(409, 'Payroll month is closed');
    const items = await db.prepare('SELECT * FROM payroll_run_items WHERE run_id=? ORDER BY employee_id').all(run.id);
    if (!items.length) throw httpErr(409, 'Payroll run has no employees');
    const totals = items.reduce((sum, item) => ({
      gross: sum.gross + Number(item.monthly_salary_minor) + Number(item.allowance_minor),
      deductions: sum.deductions + Number(item.deduction_minor),
      net: sum.net + Number(item.net_minor),
    }), { gross: 0, deductions: 0, net: 0 });
    if (!Number.isSafeInteger(totals.gross) || !Number.isSafeInteger(totals.deductions) || !Number.isSafeInteger(totals.net)
        || totals.gross <= 0 || totals.gross !== totals.net + totals.deductions) {
      throw httpErr(409, 'Payroll totals do not balance');
    }
    const expense = await accountById(run.expense_account_id, dept.id);
    const payable = await accountById(run.payable_account_id, dept.id);
    const deductionAccount = totals.deductions ? await accountById(run.deductions_account_id, dept.id) : null;
    if (!expense || expense.account_type !== 'expense' || !payable || payable.account_type !== 'liability'
        || (totals.deductions && (!deductionAccount || !['asset','liability'].includes(deductionAccount.account_type)))) {
      throw httpErr(409, 'Payroll ledger accounts are inactive or invalid');
    }
    const doc = await db.prepare(`INSERT INTO accounting_documents
      (department_id,period_id,doc_type,reference_no,document_date,counterparty,memo,status,created_by,submitted_at,approved_by,approved_at,posted_by,posted_at,created_at,updated_at)
      VALUES (?,?, 'payroll', ?,?,'Payroll',?,'posted',?,?,?,?,?,?,?,?)`)
      .run(dept.id, period.id, run.reference_no, period.ends_on, `Payroll ${period.starts_on.slice(0, 7)}`,
        run.created_by, run.submitted_at, run.approved_by, run.approved_at, req.user.id, timestamp, timestamp, timestamp);
    ledgerId = doc.lastInsertRowid;
    const lines = [{ account_id: expense.id, description: 'Payroll expense', debit_minor: totals.gross, credit_minor: 0 }];
    if (totals.net) lines.push({ account_id: payable.id, description: 'Net salaries payable', debit_minor: 0, credit_minor: totals.net });
    if (totals.deductions) lines.push({ account_id: deductionAccount.id, description: 'Manual payroll deductions', debit_minor: 0, credit_minor: totals.deductions });
    await insertLines(ledgerId, lines, timestamp);
    const changed = await db.prepare(`UPDATE payroll_runs SET status='posted',accounting_document_id=?,posted_by=?,posted_at=?,updated_at=?
      WHERE id=? AND department_id=? AND status='approved'`).run(ledgerId, req.user.id, timestamp, timestamp, run.id, dept.id);
    if (changed.changes !== 1) throw httpErr(409, 'Payroll run changed before posting');
    await audit(req.user.id, 'payroll_run_post', 'payroll_run', run.id, { accounting_document_id: ledgerId, net_minor: totals.net });
    await audit(req.user.id, 'accounts_document_post', 'accounting_document', ledgerId, { doc_type: 'payroll', reference_no: run.reference_no });
  })();
  emitDept(dept.id, 'accounts:update', { type: 'payroll_run', id: run.id, accounting_document_id: ledgerId });
  res.json(await payrollRunDetails(await db.prepare('SELECT * FROM payroll_runs WHERE id=?').get(run.id)));
});

module.exports = r;
