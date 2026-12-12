const asyncRouter = require('../async-router');
const { db, now, audit } = require('../db');
const { auth, canAccessDept, canManageDept, seesAllDepts } = require('../auth');
const { emitDept } = require('../realtime');
const { departmentHasModule } = require('../department-modules');

const r = asyncRouter();
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const conflict = (error) => error.code === '23505' || String(error.code || '').startsWith('SQLITE_CONSTRAINT');
async function activeSupDept() {
  const department = await db.prepare("SELECT id, name FROM departments WHERE code='SUP' AND active=1 ORDER BY id LIMIT 1").get();
  return department && await departmentHasModule(department.id, 'supply') ? department : null;
}

r.get('/supply/items', auth, async (req, res) => {
  const sup = await activeSupDept();
  if (!sup) return res.json({ department_id: null, rows: [] });
  if (!canAccessDept(req.user, sup.id)) return res.status(403).json({ error: 'No access to Supply items' });
  const q = String(req.query.q || '').trim().toLowerCase();
  let rows = await db.prepare('SELECT * FROM supply_items WHERE department_id=? AND active=1 ORDER BY name').all(sup.id);
  if (q) rows = rows.filter((x) => `${x.item_code} ${x.name} ${x.category || ''} ${x.location || ''}`.toLowerCase().includes(q));
  res.json({ department_id: sup.id, rows });
});

r.get('/supply/alerts', auth, async (req, res) => {
  const sup = await activeSupDept();
  if (!sup) return res.json({ department_id: null, rows: [] });
  if (!canAccessDept(req.user, sup.id)) return res.status(403).json({ error: 'No access to Supply alerts' });
  const rows = await db.prepare('SELECT * FROM supply_items WHERE department_id=? AND active=1 AND current_qty<=min_qty ORDER BY (current_qty - min_qty) ASC, name').all(sup.id);
  res.json({ department_id: sup.id, rows });
});

r.post('/supply/items', auth, async (req, res) => {
  const sup = await activeSupDept();
  if (!sup) return res.status(404).json({ error: 'Supply department is not active' });
  if (!canManageDept(req.user, sup.id)) return res.status(403).json({ error: 'Only Supply supervisors, head or owner can add store items' });
  const b = req.body || {};
  const itemCode = String(b.item_code || '').trim().toUpperCase();
  const name = String(b.name || '').trim();
  const category = String(b.category || '').trim();
  const unit = String(b.unit || 'Piece').trim();
  const location = String(b.location || '').trim();
  const minQty = Number(b.min_qty || 0);
  const openingQty = Number(b.opening_qty || 0);
  if (!itemCode || itemCode.length > 40 || !name || name.length > 120 || category.length > 80 || unit.length > 30 || location.length > 100 || !Number.isFinite(minQty) || minQty < 0 || !Number.isFinite(openingQty) || openingQty < 0) {
    return res.status(400).json({ error: 'Enter a valid item code, name, and non-negative quantities' });
  }
  const ts = now(); let item;
  try {
    await db.transaction(async () => {
      const info = await db.prepare(`INSERT INTO supply_items
        (department_id,item_code,name,category,unit,min_qty,current_qty,location,active,created_by,created_at)
        VALUES (?,?,?,?,?,?,?,?,1,?,?)`)
        .run(sup.id, itemCode, name, category || null, unit, minQty, openingQty, location || null, req.user.id, ts);
      if (openingQty > 0) {
        await db.prepare(`INSERT INTO supply_ledger
          (department_id,item_id,movement_type,qty_delta,balance_after,ref_no,note,created_by,created_at)
          VALUES (?,?,'grn',?,?,'OPENING','Opening stock',?,?)`)
          .run(sup.id, info.lastInsertRowid, openingQty, openingQty, req.user.id, ts);
      }
      await audit(req.user.id, 'supply_item_create', 'supply_item', info.lastInsertRowid, { item_code: itemCode, opening_qty: openingQty });
      item = await db.prepare('SELECT * FROM supply_items WHERE id=?').get(info.lastInsertRowid);
    })();
  } catch (error) {
    return res.status(conflict(error) ? 409 : 500).json({ error: conflict(error) ? 'An item with this code already exists' : 'Could not create item' });
  }
  emitDept(sup.id, 'supply:update', { department_id: sup.id });
  res.status(201).json(item);
});

r.get('/supply/ledger', auth, async (req, res) => {
  const sup = await activeSupDept();
  if (!sup) return res.json({ department_id: null, rows: [] });
  if (!canAccessDept(req.user, sup.id)) return res.status(403).json({ error: 'No access to Supply ledger' });
  const itemId = req.query.item_id ? Number(req.query.item_id) : null;
  const rows = await db.prepare(`SELECT l.*, i.item_code, i.name AS item_name, i.unit, u.full_name AS created_by_name
    FROM supply_ledger l JOIN supply_items i ON i.id=l.item_id JOIN users u ON u.id=l.created_by
    WHERE l.department_id=? ${itemId ? 'AND l.item_id=?' : ''} ORDER BY l.id DESC LIMIT 200`)
    .all(...(itemId ? [sup.id, itemId] : [sup.id]));
  res.json({ department_id: sup.id, rows });
});

r.post('/supply/grn', auth, async (req, res) => {
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
  const sup = await activeSupDept();
  if (!sup) return res.status(404).json({ error: 'Supply department is not active' });
  if (!canAccessDept(req.user, sup.id) || (req.user.department_id !== sup.id && req.user.role !== 'owner')) {
    return res.status(403).json({ error: 'Only Supply staff or owner can record GRN receipts' });
  }
  const b = req.body || {};
  const itemId = Number(b.item_id);
  const qty = Number(b.qty);
  const refNo = String(b.ref_no || '').trim();
  const vendorName = String(b.vendor_name || '').trim();
  const note = String(b.note || '').trim();
  if (!Number.isInteger(itemId) || itemId < 1 || !Number.isFinite(qty) || qty <= 0 || !refNo || refNo.length > 80 || vendorName.length > 120 || note.length > 500) {
    return res.status(400).json({ error: 'Choose an item, positive quantity, and GRN reference number' });
  }
  const ts = now(); let entry;
  try {
    await db.transaction(async () => {
      if (db.dialect === 'postgres') await db.prepare('SELECT pg_advisory_xact_lock(?)').get(itemId);
      const item = await db.prepare('SELECT * FROM supply_items WHERE id=? AND department_id=? AND active=1').get(itemId, sup.id);
      if (!item) throw httpErr(404, 'Active Supply item not found');
      const nextBalance = Math.round((Number(item.current_qty) + qty) * 1000) / 1000;
      await db.prepare('UPDATE supply_items SET current_qty=? WHERE id=?').run(nextBalance, item.id);
      const info = await db.prepare(`INSERT INTO supply_ledger
        (department_id,item_id,movement_type,qty_delta,balance_after,ref_no,vendor_name,note,created_by,created_at)
        VALUES (?,?,'grn',?,?,?,?,?,?,?)`)
        .run(sup.id, item.id, qty, nextBalance, refNo, vendorName || null, note || null, req.user.id, ts);
      await audit(req.user.id, 'supply_grn', 'supply_item', item.id, { qty, balance_after: nextBalance, ref_no: refNo });
      entry = await db.prepare('SELECT l.*, i.item_code, i.name AS item_name FROM supply_ledger l JOIN supply_items i ON i.id=l.item_id WHERE l.id=?').get(info.lastInsertRowid);
    })();
  } catch (error) {
    return res.status(error.status || 500).json({ error: error.status ? error.message : 'Could not record GRN' });
  }
  emitDept(sup.id, 'supply:update', { department_id: sup.id });
  res.status(201).json(entry);
});

const selectIndent = `SELECT ind.*, i.item_code, i.name AS item_name, i.unit, i.current_qty,
    d.name AS requesting_dept_name, ru.full_name AS requested_by_name, au.full_name AS approved_by_name, iu.full_name AS issued_by_name
  FROM supply_indents ind
  JOIN supply_items i ON i.id=ind.item_id
  JOIN departments d ON d.id=ind.requesting_dept_id
  JOIN users ru ON ru.id=ind.requested_by
  LEFT JOIN users au ON au.id=ind.approved_by
  LEFT JOIN users iu ON iu.id=ind.issued_by`;

r.get('/supply/indents', auth, async (req, res) => {
  const sup = await activeSupDept();
  if (!sup) return res.json({ department_id: null, rows: [] });
  const isSupOrAll = seesAllDepts(req.user) || req.user.department_id === sup.id;
  let rows;
  if (isSupOrAll) {
    rows = await db.prepare(`${selectIndent} WHERE ind.department_id=?
      ORDER BY CASE ind.status WHEN 'requested' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, ind.id DESC LIMIT 150`).all(sup.id);
  } else if (req.user.role === 'field') {
    rows = await db.prepare(`${selectIndent} WHERE ind.department_id=? AND ind.requested_by=? ORDER BY ind.id DESC LIMIT 100`).all(sup.id, req.user.id);
  } else {
    rows = await db.prepare(`${selectIndent} WHERE ind.department_id=? AND ind.requesting_dept_id=? ORDER BY ind.id DESC LIMIT 100`).all(sup.id, req.user.department_id);
  }
  res.json({ department_id: sup.id, rows });
});

r.post('/supply/indents', auth, async (req, res) => {
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors cannot raise indents' });
  const sup = await activeSupDept();
  if (!sup) return res.status(404).json({ error: 'Supply department is not active' });
  const b = req.body || {};
  const itemId = Number(b.item_id);
  const qty = Number(b.qty_requested);
  const purpose = String(b.purpose || '').trim();
  const reqDeptId = req.user.department_id || (b.requesting_dept_id ? Number(b.requesting_dept_id) : sup.id);
  if (!Number.isInteger(itemId) || itemId < 1 || !Number.isFinite(qty) || qty <= 0 || !purpose || purpose.length > 500) {
    return res.status(400).json({ error: 'Select an item, positive quantity, and purpose (up to 500 characters)' });
  }
  const item = await db.prepare('SELECT id FROM supply_items WHERE id=? AND department_id=? AND active=1').get(itemId, sup.id);
  if (!item) return res.status(404).json({ error: 'Active Supply item not found' });
  const ts = now();
  const info = await db.prepare(`INSERT INTO supply_indents
    (department_id,requesting_dept_id,requested_by,item_id,qty_requested,purpose,status,created_at,updated_at)
    VALUES (?,?,?,?,?,?,'requested',?,?)`).run(sup.id, reqDeptId, req.user.id, item.id, qty, purpose, ts, ts);
  await audit(req.user.id, 'supply_indent_create', 'supply_indent', info.lastInsertRowid, { item_id: item.id, qty_requested: qty });
  emitDept(sup.id, 'supply:update', { department_id: sup.id });
  res.status(201).json(await db.prepare(`${selectIndent} WHERE ind.id=?`).get(info.lastInsertRowid));
});

r.post('/supply/indents/:id/decide', auth, async (req, res) => {
  const sup = await activeSupDept();
  if (!sup) return res.status(404).json({ error: 'Supply department is not active' });
  if (!canManageDept(req.user, sup.id)) return res.status(403).json({ error: 'Only Supply supervisors, head or owner can approve or reject indents' });
  const decision = String((req.body || {}).decision || '').trim();
  const note = String((req.body || {}).note || '').trim();
  if (!['approved', 'rejected'].includes(decision) || note.length > 500 || (decision === 'rejected' && !note)) {
    return res.status(400).json({ error: 'Choose approved or rejected; rejection requires a reason' });
  }
  const ind = await db.prepare('SELECT * FROM supply_indents WHERE id=? AND department_id=?').get(req.params.id, sup.id);
  if (!ind) return res.status(404).json({ error: 'Indent not found' });
  if (ind.status !== 'requested') return res.status(409).json({ error: 'This indent has already been decided' });
  const ts = now();
  const changed = await db.prepare(`UPDATE supply_indents SET status=?,approved_by=?,approved_at=?,decision_note=?,updated_at=? WHERE id=? AND status='requested'`)
    .run(decision, req.user.id, ts, note || null, ts, ind.id);
  if (changed.changes !== 1) return res.status(409).json({ error: 'Indent was updated by another reviewer' });
  await audit(req.user.id, `supply_indent_${decision}`, 'supply_indent', ind.id, { note: note || null });
  emitDept(sup.id, 'supply:update', { department_id: sup.id });
  res.json(await db.prepare(`${selectIndent} WHERE ind.id=?`).get(ind.id));
});

r.post('/supply/indents/:id/issue', auth, async (req, res) => {
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
  const sup = await activeSupDept();
  if (!sup) return res.status(404).json({ error: 'Supply department is not active' });
  if (!canAccessDept(req.user, sup.id) || (req.user.department_id !== sup.id && req.user.role !== 'owner')) {
    return res.status(403).json({ error: 'Only Supply staff or owner can issue stock' });
  }
  const ind = await db.prepare('SELECT * FROM supply_indents WHERE id=? AND department_id=?').get(req.params.id, sup.id);
  if (!ind) return res.status(404).json({ error: 'Indent not found' });
  if (ind.status !== 'approved') return res.status(409).json({ error: 'Indent must be approved before issuing stock' });
  const qtyIssued = (req.body || {}).qty_issued !== undefined ? Number(req.body.qty_issued) : Number(ind.qty_requested);
  if (!Number.isFinite(qtyIssued) || qtyIssued <= 0 || qtyIssued > Number(ind.qty_requested)) {
    return res.status(400).json({ error: 'Issued quantity must be positive and not exceed requested quantity' });
  }
  const ts = now();
  try {
    await db.transaction(async () => {
      if (db.dialect === 'postgres') await db.prepare('SELECT pg_advisory_xact_lock(?)').get(ind.item_id);
      const item = await db.prepare('SELECT * FROM supply_items WHERE id=?').get(ind.item_id);
      if (!item || Number(item.current_qty) < qtyIssued) {
        throw httpErr(409, `Insufficient stock (${item ? item.current_qty : 0} available)`);
      }
      const nextBalance = Math.round((Number(item.current_qty) - qtyIssued) * 1000) / 1000;
      const updatedInd = await db.prepare(`UPDATE supply_indents SET status='issued',qty_issued=?,issued_by=?,issued_at=?,updated_at=? WHERE id=? AND status='approved'`)
        .run(qtyIssued, req.user.id, ts, ts, ind.id);
      if (updatedInd.changes !== 1) throw httpErr(409, 'Indent was updated by another operator');
      await db.prepare('UPDATE supply_items SET current_qty=? WHERE id=?').run(nextBalance, item.id);
      await db.prepare(`INSERT INTO supply_ledger
        (department_id,item_id,movement_type,qty_delta,balance_after,ref_no,indent_id,note,created_by,created_at)
        VALUES (?,?,'issue',?,?,?,?,?,?,?)`)
        .run(sup.id, item.id, -qtyIssued, nextBalance, `IND-${ind.id}`, ind.id, `Issued for: ${ind.purpose}`, req.user.id, ts);
      await audit(req.user.id, 'supply_indent_issue', 'supply_indent', ind.id, { item_id: item.id, qty_issued: qtyIssued, balance_after: nextBalance });
    })();
  } catch (error) {
    return res.status(error.status || 500).json({ error: error.status ? error.message : 'Could not issue stock' });
  }
  emitDept(sup.id, 'supply:update', { department_id: sup.id });
  res.json(await db.prepare(`${selectIndent} WHERE ind.id=?`).get(ind.id));
});

// ---------------- Stock-take & Variance Approval ----------------
r.get('/supply/stock-take', auth, async (req, res) => {
  const sup = await activeSupDept();
  if (!sup) return res.json({ department_id: null, rows: [] });
  if (!canAccessDept(req.user, sup.id)) return res.status(403).json({ error: 'No access to Supply stock-take' });
  const rows = await db.prepare(`SELECT st.*, i.item_code, i.name AS item_name, i.unit, cu.full_name AS counted_by_name, au.full_name AS approved_by_name
    FROM supply_stock_takes st JOIN supply_items i ON i.id=st.item_id
    JOIN users cu ON cu.id=st.counted_by LEFT JOIN users au ON au.id=st.approved_by
    WHERE st.department_id=? ORDER BY CASE WHEN st.status='pending' THEN 0 ELSE 1 END, st.id DESC LIMIT 100`).all(sup.id);
  res.json({ department_id: sup.id, rows });
});

r.post('/supply/stock-take', auth, async (req, res) => {
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
  const sup = await activeSupDept();
  if (!sup) return res.status(404).json({ error: 'Supply department is not active' });
  if (!canAccessDept(req.user, sup.id) || (req.user.department_id !== sup.id && req.user.role !== 'owner')) {
    return res.status(403).json({ error: 'Only Supply staff or owner can submit stock-take counts' });
  }
  const b = req.body || {};
  const itemId = Number(b.item_id);
  const physicalQty = Number(b.physical_qty);
  const note = String(b.note || '').trim();
  if (!Number.isInteger(itemId) || itemId < 1 || !Number.isFinite(physicalQty) || physicalQty < 0 || note.length > 500) {
    return res.status(400).json({ error: 'Choose an item and non-negative physical count' });
  }
  const item = await db.prepare('SELECT * FROM supply_items WHERE id=? AND department_id=? AND active=1').get(itemId, sup.id);
  if (!item) return res.status(404).json({ error: 'Active Supply item not found' });
  const variance = Math.round((physicalQty - Number(item.current_qty)) * 1000) / 1000;
  const ts = now();
  const info = await db.prepare(`INSERT INTO supply_stock_takes
    (department_id,item_id,system_qty,physical_qty,variance,status,counted_by,counted_at,note)
    VALUES (?,?,?,?,?,'pending',?,?,?)`).run(sup.id, item.id, item.current_qty, physicalQty, variance, req.user.id, ts, note || null);
  await audit(req.user.id, 'supply_stock_take', 'supply_stock_take', info.lastInsertRowid, { item_id: item.id, variance });
  emitDept(sup.id, 'supply:update', { department_id: sup.id });
  const row = await db.prepare(`SELECT st.*, i.item_code, i.name AS item_name, i.unit, cu.full_name AS counted_by_name
    FROM supply_stock_takes st JOIN supply_items i ON i.id=st.item_id JOIN users cu ON cu.id=st.counted_by WHERE st.id=?`).get(info.lastInsertRowid);
  res.status(201).json(row);
});

r.post('/supply/stock-take/:id/decide', auth, async (req, res) => {
  const sup = await activeSupDept();
  if (!sup) return res.status(404).json({ error: 'Supply department is not active' });
  if (!canManageDept(req.user, sup.id)) return res.status(403).json({ error: 'Only Supply supervisors, head or owner can approve stock-take adjustments' });
  const decision = String((req.body || {}).decision || '').trim();
  if (!['approved', 'rejected'].includes(decision)) return res.status(400).json({ error: 'Decision must be approved or rejected' });
  const st = await db.prepare('SELECT * FROM supply_stock_takes WHERE id=? AND department_id=?').get(req.params.id, sup.id);
  if (!st) return res.status(404).json({ error: 'Stock-take record not found' });
  if (st.status !== 'pending') return res.status(409).json({ error: 'Stock-take is already decided' });
  const ts = now();
  try {
    await db.transaction(async () => {
      if (db.dialect === 'postgres') await db.prepare('SELECT pg_advisory_xact_lock(?)').get(st.item_id);
      const changed = await db.prepare(`UPDATE supply_stock_takes SET status=?,approved_by=?,approved_at=? WHERE id=? AND status='pending'`)
        .run(decision, req.user.id, ts, st.id);
      if (changed.changes !== 1) throw httpErr(409, 'Stock-take was updated by another reviewer');
      if (decision === 'approved') {
        const item = await db.prepare('SELECT * FROM supply_items WHERE id=?').get(st.item_id);
        const delta = Math.round((Number(st.physical_qty) - Number(item.current_qty)) * 1000) / 1000;
        await db.prepare('UPDATE supply_items SET current_qty=? WHERE id=?').run(st.physical_qty, item.id);
        if (delta !== 0) {
          await db.prepare(`INSERT INTO supply_ledger
            (department_id,item_id,movement_type,qty_delta,balance_after,ref_no,note,created_by,created_at)
            VALUES (?,?,'adjustment',?,?,?,?,?,?)`)
            .run(sup.id, item.id, delta, st.physical_qty, `ST-${st.id}`, st.note || 'Stock-take variance adjustment', req.user.id, ts);
        }
      }
      await audit(req.user.id, `supply_stock_take_${decision}`, 'supply_stock_take', st.id, { item_id: st.item_id, variance: st.variance });
    })();
  } catch (error) {
    return res.status(error.status || 500).json({ error: error.status ? error.message : 'Could not update stock-take' });
  }
  emitDept(sup.id, 'supply:update', { department_id: sup.id });
  res.json({ ok: true, status: decision });
});

module.exports = r;
