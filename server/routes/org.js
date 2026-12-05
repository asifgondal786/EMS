// Login, departments, employees, trades.
const express = require('express');
const bcrypt = require('bcryptjs');
const { db, now, audit } = require('../db');
const { sign, auth, requireRole, seesAllDepts, canAccessDept, canConfigureDept, isManager } = require('../auth');
const { isOnline } = require('../realtime');

const r = express.Router();
const ROLES = ['owner', 'head', 'supervisor', 'staff', 'field', 'auditor', 'itadmin'];

r.post('/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  const u = db.prepare('SELECT * FROM users WHERE username=? AND active=1').get(String(username || '').trim());
  if (!u || !bcrypt.compareSync(String(password || ''), u.password_hash)) return res.status(401).json({ error: 'Wrong username or password' });
  audit(u.id, 'login', 'user', u.id);
  res.json({ token: sign(u), user: publicUser(u) });
});

const publicUser = (u) => ({ id: u.id, username: u.username, full_name: u.full_name, role: u.role, department_id: u.department_id, trade_id: u.trade_id, phone: u.phone });

r.get('/me', auth, (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
  res.json(publicUser(u));
});

r.get('/departments', auth, (req, res) => {
  const rows = db.prepare('SELECT * FROM departments WHERE active=1 ORDER BY id').all();
  res.json(seesAllDepts(req.user) ? rows : rows.filter((d) => d.id === req.user.department_id));
});

// Everything the UI needs to build menus and forms for one department in a single call.
r.get('/departments/:id/config', auth, (req, res) => {
  const id = Number(req.params.id);
  if (!canAccessDept(req.user, id)) return res.status(403).json({ error: 'No access to this department' });
  const { loadDefs } = require('../custom');
  const recordTypes = db.prepare('SELECT * FROM record_types WHERE department_id=? AND active=1 ORDER BY id').all(id)
    .map((rt) => ({ ...rt, fields: loadDefs({ recordTypeId: rt.id }) }));
  res.json({
    trades: db.prepare('SELECT * FROM trades WHERE department_id=? AND active=1 ORDER BY name').all(id),
    taskFields: loadDefs({ deptId: id, scope: 'task' }),
    employeeFields: loadDefs({ deptId: id, scope: 'employee' }),
    recordTypes,
  });
});

r.get('/users', auth, (req, res) => {
  const dept = req.query.dept ? Number(req.query.dept) : null;
  let sql = `SELECT u.id, u.username, u.full_name, u.role, u.department_id, u.trade_id, u.phone, t.name AS trade
             FROM users u LEFT JOIN trades t ON t.id=u.trade_id WHERE u.active=1`;
  const args = [];
  if (!seesAllDepts(req.user)) { sql += ' AND u.department_id=?'; args.push(req.user.department_id); }
  else if (dept) { sql += ' AND u.department_id=?'; args.push(dept); }
  const rows = db.prepare(sql + ' ORDER BY u.full_name').all(...args);
  res.json(rows.map((u) => ({ ...u, online: isOnline(u.id) })));
});

r.post('/users', auth, (req, res) => {
  const b = req.body || {};
  const deptId = Number(b.department_id);
  if (!canConfigureDept(req.user, deptId) && !(req.user.role === 'supervisor' && req.user.department_id === deptId))
    return res.status(403).json({ error: 'Not allowed' });
  if (!b.username || !b.password || !b.full_name) return res.status(400).json({ error: 'username, password, full_name required' });
  if (String(b.password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  const role = ROLES.includes(b.role) ? b.role : 'staff';
  if (role === 'owner' && req.user.role !== 'owner') return res.status(403).json({ error: 'Only an owner can create an owner' });
  try {
    const info = db.prepare('INSERT INTO users (username,password_hash,full_name,role,department_id,trade_id,phone,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(String(b.username).trim().toLowerCase(), bcrypt.hashSync(String(b.password), 10), b.full_name, role, deptId || null, b.trade_id || null, b.phone || null, now());
    audit(req.user.id, 'create', 'user', info.lastInsertRowid, { username: b.username, role });
    res.status(201).json({ id: info.lastInsertRowid });
  } catch (e) {
    res.status(400).json({ error: String(e.message).includes('UNIQUE') ? 'Username already exists' : e.message });
  }
});

// ---- Trades (department defines its own tradesman / skill types) ----
r.get('/trades', auth, (req, res) => {
  const dept = Number(req.query.dept || req.user.department_id);
  if (!canAccessDept(req.user, dept)) return res.status(403).json({ error: 'No access' });
  res.json(db.prepare('SELECT * FROM trades WHERE department_id=? AND active=1 ORDER BY name').all(dept));
});
r.post('/trades', auth, (req, res) => {
  const dept = Number(req.body.department_id || req.user.department_id);
  if (!canConfigureDept(req.user, dept)) return res.status(403).json({ error: 'Only the department head or owner can add trades' });
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'name required' });
  try {
    const info = db.prepare('INSERT INTO trades (department_id, name) VALUES (?,?)').run(dept, name);
    audit(req.user.id, 'create', 'trade', info.lastInsertRowid, { name, dept });
    res.status(201).json({ id: info.lastInsertRowid, name });
  } catch { res.status(400).json({ error: 'Trade already exists' }); }
});
r.delete('/trades/:id', auth, (req, res) => {
  const t = db.prepare('SELECT * FROM trades WHERE id=?').get(req.params.id);
  if (!t) return res.status(404).json({ error: 'Not found' });
  if (!canConfigureDept(req.user, t.department_id)) return res.status(403).json({ error: 'Not allowed' });
  db.prepare('UPDATE trades SET active=0 WHERE id=?').run(t.id);
  audit(req.user.id, 'delete', 'trade', t.id);
  res.json({ ok: true });
});

module.exports = r;
