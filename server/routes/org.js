// Login, departments, employees, trades.
const express = require('express');
const bcrypt = require('bcryptjs');
const { db, now, audit } = require('../db');
const {
  auth, requireRole, seesAllDepts, canAccessDept, canConfigureDept, isManager,
  newSession, rotateRefreshToken, revokeRefreshToken, revokeUserSessions,
  readRefreshCookie, setRefreshCookie, clearRefreshCookie,
} = require('../auth');
const { isOnline, disconnectUser } = require('../realtime');

const r = express.Router();
const ROLES = ['owner', 'head', 'supervisor', 'staff', 'field', 'auditor', 'itadmin'];

r.post('/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  if (String(username || '').length > 80 || String(password || '').length > 128) return res.status(400).json({ error: 'Username or password is too long' });
  const u = db.prepare('SELECT * FROM users WHERE username=? AND active=1').get(String(username || '').trim());
  if (!u || !bcrypt.compareSync(String(password || ''), u.password_hash)) return res.status(401).json({ error: 'Wrong username or password' });
  audit(u.id, 'login', 'user', u.id);
  revokeRefreshToken(readRefreshCookie(req));
  const session = newSession(u);
  setRefreshCookie(res, session.refreshToken);
  res.json({ token: session.token, user: publicUser(u) });
});

const publicUser = (u) => ({ id: u.id, username: u.username, full_name: u.full_name, role: u.role, department_id: u.department_id, trade_id: u.trade_id, phone: u.phone, must_change_password: Boolean(u.must_change_password) });

r.post('/auth/refresh', (req, res) => {
  const session = rotateRefreshToken(readRefreshCookie(req));
  if (!session) {
    clearRefreshCookie(res);
    return res.status(401).json({ error: 'Session expired. Please sign in again.' });
  }
  setRefreshCookie(res, session.refreshToken);
  res.json({ token: session.token });
});

r.post('/auth/logout', (req, res) => {
  revokeRefreshToken(readRefreshCookie(req));
  clearRefreshCookie(res);
  res.json({ ok: true });
});

r.post('/auth/change-password', auth, (req, res) => {
  const b = req.body || {};
  const current = String(b.current_password || '');
  const next = String(b.new_password || '');
  if (current.length > 128) return res.status(400).json({ error: 'Current password is too long' });
  const user = db.prepare('SELECT * FROM users WHERE id=? AND active=1').get(req.user.id);
  if (!user || !bcrypt.compareSync(current, user.password_hash)) return res.status(400).json({ error: 'Current password is incorrect' });
  if (next.length < 12 || next.length > 128) return res.status(400).json({ error: 'New password must be 12 to 128 characters' });
  if (bcrypt.compareSync(next, user.password_hash)) return res.status(400).json({ error: 'Choose a different password' });

  let updated; let session;
  db.transaction(() => {
    db.prepare('UPDATE users SET password_hash=?, must_change_password=0 WHERE id=?').run(bcrypt.hashSync(next, 10), user.id);
    revokeUserSessions(user.id);
    audit(user.id, 'change_password', 'user', user.id);
    updated = db.prepare('SELECT * FROM users WHERE id=?').get(user.id);
    session = newSession(updated);
  })();
  setRefreshCookie(res, session.refreshToken);
  res.once('finish', () => setTimeout(() => disconnectUser(user.id), 100));
  res.json({ token: session.token, user: publicUser(updated) });
});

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
  const username = String(b.username || '').trim().toLowerCase();
  const fullName = String(b.full_name || '').trim();
  const password = String(b.password || '');
  const phone = String(b.phone || '').trim();
  const deptId = Number(b.department_id);
  if (!canConfigureDept(req.user, deptId) && !(req.user.role === 'supervisor' && req.user.department_id === deptId))
    return res.status(403).json({ error: 'Not allowed' });
  if (!username || !password || !fullName) return res.status(400).json({ error: 'username, password, full_name required' });
  if (username.length > 80 || fullName.length > 120 || password.length > 128 || phone.length > 40)
    return res.status(400).json({ error: 'A user field exceeds its maximum length' });
  if (password.length < 12) return res.status(400).json({ error: 'Password must be at least 12 characters' });
  const role = ROLES.includes(b.role) ? b.role : 'staff';
  if (role === 'owner' && req.user.role !== 'owner') return res.status(403).json({ error: 'Only an owner can create an owner' });
  try {
    const info = db.prepare('INSERT INTO users (username,password_hash,full_name,role,department_id,trade_id,phone,must_change_password,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(username, bcrypt.hashSync(password, 10), fullName, role, deptId || null, b.trade_id || null, phone || null, 1, now());
    audit(req.user.id, 'create', 'user', info.lastInsertRowid, { username, role });
    res.status(201).json({ id: info.lastInsertRowid });
  } catch (e) {
    res.status(400).json({ error: String(e.message).includes('UNIQUE') ? 'Username already exists' : e.message });
  }
});

r.post('/users/:id/password-reset', auth, (req, res) => {
  const target = db.prepare('SELECT id, username, department_id FROM users WHERE id=? AND active=1').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (!canManageDept(req.user, target.department_id)) return res.status(403).json({ error: 'Not allowed to reset this user password' });
  const temporaryPassword = String((req.body || {}).temporary_password || '');
  if (temporaryPassword.length < 12 || temporaryPassword.length > 128) return res.status(400).json({ error: 'Temporary password must be 12 to 128 characters' });

  db.transaction(() => {
    db.prepare('UPDATE users SET password_hash=?, must_change_password=1 WHERE id=?')
      .run(bcrypt.hashSync(temporaryPassword, 10), target.id);
    revokeUserSessions(target.id);
    audit(req.user.id, 'reset_password', 'user', target.id, { username: target.username });
  })();
  res.once('finish', () => setTimeout(() => disconnectUser(target.id), 100));
  res.json({ ok: true, must_change_password: true });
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
