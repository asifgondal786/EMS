const { assertConfig } = require('./config');
assertConfig();
const jwt = require('jsonwebtoken');
const { db } = require('./db');

const SECRET = process.env.JWT_SECRET || 'change-me-in-production';
const MANAGER_ROLES = ['owner', 'head', 'supervisor'];
const ALL_DEPT_ROLES = ['owner', 'auditor', 'itadmin'];

const sign = (u) => jwt.sign({ id: u.id }, SECRET, { expiresIn: '12h' });

function userFromToken(token) {
  try {
    const { id } = jwt.verify(token, SECRET);
    return db.prepare('SELECT id, username, full_name, role, department_id, trade_id FROM users WHERE id=? AND active=1').get(id);
  } catch { return null; }
}

function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const user = userFromToken(h.startsWith('Bearer ') ? h.slice(7) : '');
  if (!user) return res.status(401).json({ error: 'Not authenticated' });
  req.user = user;
  next();
}

const isManager = (u) => MANAGER_ROLES.includes(u.role);
const seesAllDepts = (u) => ALL_DEPT_ROLES.includes(u.role);
const canAccessDept = (u, deptId) => seesAllDepts(u) || u.department_id === Number(deptId);
// Who may change data in a department: owner anywhere, head / supervisor in their own department
const canManageDept = (u, deptId) => u.role === 'owner' || (['head', 'supervisor'].includes(u.role) && u.department_id === Number(deptId));
const canConfigureDept = (u, deptId) => u.role === 'owner' || u.role === 'itadmin' || (u.role === 'head' && u.department_id === Number(deptId));

const requireRole = (...roles) => (req, res, next) =>
  roles.includes(req.user.role) ? next() : res.status(403).json({ error: 'Not allowed for your role' });

module.exports = { sign, auth, userFromToken, isManager, seesAllDepts, canAccessDept, canManageDept, canConfigureDept, requireRole };
