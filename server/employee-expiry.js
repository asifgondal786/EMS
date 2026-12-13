const { db } = require('./db');
const { loadDefs, fieldCanView } = require('./custom');
const { emitUser } = require('./realtime');

const DAY_MS = 86400000;

function clockValue(clock) {
  const value = typeof clock === 'function' ? clock() : new Date();
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError('Expiry clock must return a valid date or timestamp');
  return date;
}

function daysUntilExpiry(value, today) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const expiry = Date.parse(`${value}T00:00:00.000Z`);
  const current = Date.parse(`${today}T00:00:00.000Z`);
  if (!Number.isFinite(expiry) || new Date(expiry).toISOString().slice(0, 10) !== value) return null;
  return (expiry - current) / DAY_MS;
}

function expiryThresholds(field) {
  const configured = field.rules && field.rules.expiry_alert_days;
  if (configured === undefined || configured === null || configured === '') return [30];
  const values = Array.isArray(configured) ? configured : typeof configured === 'string' ? configured.split(',') : null;
  if (!values) throw new Error(`Invalid expiry alert thresholds for ${field.key}`);
  const thresholds = values.map(Number);
  if (!thresholds.length) return [30];
  if (thresholds.length > 10 || thresholds.some((days) => !Number.isInteger(days) || days < 0 || days > 3650)
    || new Set(thresholds).size !== thresholds.length) {
    throw new Error(`Invalid expiry alert thresholds for ${field.key}`);
  }
  return thresholds;
}

function parseEmployeeData(user) {
  try {
    const value = JSON.parse(user.custom || '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new Error(`Employee ${user.id} has invalid custom-field data`);
  }
}

function expiryStatus(value, daysUntil) {
  if (value === undefined || value === null || value === '') return 'not_set';
  if (daysUntil === null) return 'invalid';
  if (daysUntil < 0) return 'expired';
  if (daysUntil === 0) return 'due';
  return daysUntil <= 30 ? 'expiring' : 'valid';
}

async function getDepartmentExpiryRows(departmentId, viewer, clock = () => new Date()) {
  const today = clockValue(clock).toISOString().slice(0, 10);
  const fields = (await loadDefs({ deptId: departmentId, scope: 'employee' }))
    .filter((field) => field.type === 'date' && fieldCanView(viewer, field));
  const employees = await db.prepare(`SELECT id,full_name,department_id,custom FROM users
    WHERE department_id=? AND active=1 ORDER BY full_name,id`).all(departmentId);
  const rows = [];
  for (const employee of employees) {
    const data = parseEmployeeData(employee);
    for (const field of fields) {
      const value = data[field.key];
      const expiryDate = typeof value === 'string' ? value.trim() : '';
      const daysUntil = expiryDate ? daysUntilExpiry(expiryDate, today) : null;
      rows.push({
        employee_id: employee.id,
        employee_name: employee.full_name,
        field_id: field.id,
        field_key: field.key,
        field_label: field.label,
        field_label_ur: field.label_ur,
        expiry_date: expiryDate || null,
        days_until: daysUntil,
        status: expiryStatus(expiryDate, daysUntil),
        alert_thresholds: expiryThresholds(field),
      });
    }
  }
  return rows;
}

async function getDepartmentExpiryBadges(departmentId, viewer, clock = () => new Date()) {
  const rows = await getDepartmentExpiryRows(departmentId, viewer, clock);
  return rows
    .filter((row) => row.status === 'expired' || row.status === 'due' || row.status === 'expiring')
    .map((row) => ({
      employee_id: row.employee_id,
      field_label: row.field_label,
      field_label_ur: row.field_label_ur,
      status: row.status === 'expired' ? 'expired' : 'expiring_soon',
    }));
}

async function runEmployeeExpiryAlerts(clock = () => new Date()) {
  const timestamp = clockValue(clock).toISOString();
  const today = timestamp.slice(0, 10);
  const departments = await db.prepare(`SELECT DISTINCT department_id FROM field_defs
    WHERE scope='employee' AND type='date' AND COALESCE(archived,0)=0 ORDER BY department_id`).all();
  let checked = 0;
  const alerts = [];
  for (const { department_id: departmentId } of departments) {
    const fields = (await loadDefs({ deptId: departmentId, scope: 'employee' }))
      .filter((field) => field.type === 'date');
    const employees = await db.prepare(`SELECT id,full_name,department_id,supervisor_id,custom FROM users
      WHERE department_id=? AND active=1 ORDER BY id`).all(departmentId);
    const head = await db.prepare(`SELECT id,role,department_id,active FROM users
      WHERE department_id=? AND role='head' AND active=1 ORDER BY id LIMIT 1`).get(departmentId);
    for (const employee of employees) {
      const data = parseEmployeeData(employee);
      for (const field of fields) {
        checked++;
        const expiryDate = typeof data[field.key] === 'string' ? data[field.key].trim() : '';
        const daysUntil = daysUntilExpiry(expiryDate, today);
        if (daysUntil === null || daysUntil < 0) continue;
        const dueThresholds = expiryThresholds(field).filter((threshold) => threshold === daysUntil);
        for (const threshold of dueThresholds) {
          const recipients = [];
          if (head && fieldCanView(head, field)) recipients.push(head);
          if (employee.supervisor_id) {
            const supervisor = await db.prepare(`SELECT id,role,department_id,active FROM users
              WHERE id=? AND department_id=? AND role='supervisor' AND active=1`)
              .get(employee.supervisor_id, departmentId);
            if (supervisor && fieldCanView(supervisor, field)) recipients.push(supervisor);
          }
          const uniqueRecipients = [...new Map(recipients.map((recipient) => [recipient.id, recipient])).values()];
          if (!uniqueRecipients.length) continue;
          const inserted = await db.prepare(`INSERT INTO employee_expiry_alerts
            (employee_id,field_id,expiry_date,threshold_days,notified_at)
            VALUES (?,?,?,?,?) ON CONFLICT(employee_id,field_id,expiry_date,threshold_days) DO NOTHING`)
            .run(employee.id, field.id, expiryDate, threshold, timestamp);
          if (!inserted.changes) continue;
          const alert = {
            employee_id: employee.id,
            field_id: field.id,
            expiry_date: expiryDate,
            threshold_days: threshold,
            recipient_ids: uniqueRecipients.map((recipient) => recipient.id),
          };
          alerts.push(alert);
          const text = threshold === 0
            ? `${employee.full_name}: ${field.label} expires today`
            : `${employee.full_name}: ${field.label} expires in ${threshold} day${threshold === 1 ? '' : 's'}`;
          for (const recipient of uniqueRecipients) {
            emitUser(recipient.id, 'notify', {
              user_id: recipient.id,
              type: 'employee_expiry',
              text,
              employee_id: employee.id,
              field_key: field.key,
              expiry_date: expiryDate,
              threshold_days: threshold,
            });
          }
        }
      }
    }
  }
  return { checked, alerted: alerts.length, alerts };
}

const expiryScheduler = setInterval(() => {
  runEmployeeExpiryAlerts().catch((error) => console.error('Employee expiry alert scheduler failed:', error));
}, 6 * 60 * 60 * 1000);
if (typeof expiryScheduler.unref === 'function') expiryScheduler.unref();
function stopEmployeeExpiryScheduler() {
  clearInterval(expiryScheduler);
}

module.exports = { getDepartmentExpiryRows, getDepartmentExpiryBadges, runEmployeeExpiryAlerts, expiryThresholds, daysUntilExpiry, stopEmployeeExpiryScheduler };
