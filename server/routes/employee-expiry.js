const asyncRouter = require('../async-router');
const { auth, canAccessDept } = require('../auth');
const { getDepartmentExpiryRows } = require('../employee-expiry');

const r = asyncRouter();

r.get('/employee-expiry', auth, async (req, res) => {
  const departmentId = Number(req.query.dept || req.user.department_id);
  if (req.user.role !== 'head' || departmentId !== Number(req.user.department_id)
    || !canAccessDept(req.user, departmentId)) {
    return res.status(403).json({ error: 'Only the department head can view employee expiry dates' });
  }
  res.json({ rows: await getDepartmentExpiryRows(departmentId, req.user) });
});

module.exports = r;
