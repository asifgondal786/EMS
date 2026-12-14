const asyncRouter = require('../async-router');
const { db, now, audit } = require('../db');
const { auth, canAccessDept, canManageDept, seesAllDepts } = require('../auth');
const { emitDept, emitTaskUpdate, emitOrg } = require('../realtime');
const { todayLocal, addDays } = require('../time');
const { departmentForModule, departmentHasModule } = require('../department-modules');

const r = asyncRouter();
const unavailableModule = (res) => res.status(404).json({
  error: 'Technical module is not enabled for this department',
  code: 'department_module_disabled',
});
function emptyOrUnavailable(req, res) {
  return req.query.dept ? unavailableModule(res) : res.json({ department_id: null, rows: [] });
}
const PRIORITIES = ['urgent', 'high', 'normal', 'low'];
const SLA_MINUTES = { urgent: 60, high: 240, normal: 480, low: 1440 };
const TICKET_STATUSES = ['received', 'assigned', 'on_the_way', 'working', 'fixed', 'closed', 'reopened'];
const FREQUENCIES = new Set(['daily', 'weekly', 'monthly']);

const validDate = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
};
async function activeTechDept(req) {
  return departmentForModule({
    key: 'technical',
    requestedDepartmentId: req.query.dept ?? (req.body || {}).department_id,
    userDepartmentId: req.user.department_id,
    fallbackCode: 'TECH',
  });
}

const selectTicket = `SELECT tk.*, req.full_name AS requester_name, asg.full_name AS assigned_to_name,
    t.status AS task_status, t.progress AS task_progress
  FROM tech_tickets tk
  JOIN users req ON req.id=tk.requester_id
  LEFT JOIN users asg ON asg.id=tk.assigned_to
  LEFT JOIN tasks t ON t.id=tk.task_id`;

r.get('/tech/tickets', auth, async (req, res) => {
  const tech = await activeTechDept(req);
  if (!tech) return emptyOrUnavailable(req, res);
  if (req.query.dept && !canAccessDept(req.user, tech.id)) return res.status(403).json({ error: 'No access to Technical tickets' });
  const isTechManager = canManageDept(req.user, tech.id) || seesAllDepts(req.user);
  let rows;
  if (isTechManager) {
    rows = await db.prepare(`${selectTicket} WHERE tk.department_id=?
      ORDER BY CASE WHEN tk.status IN ('closed') THEN 1 ELSE 0 END, tk.sla_due_at ASC, tk.id DESC LIMIT 150`).all(tech.id);
  } else if (req.user.department_id === tech.id) {
    rows = await db.prepare(`${selectTicket} WHERE tk.department_id=? AND (tk.assigned_to=? OR tk.requester_id=?)
      ORDER BY CASE WHEN tk.status IN ('closed') THEN 1 ELSE 0 END, tk.sla_due_at ASC, tk.id DESC LIMIT 150`).all(tech.id, req.user.id, req.user.id);
  } else {
    rows = await db.prepare(`${selectTicket} WHERE tk.department_id=? AND tk.requester_id=?
      ORDER BY tk.id DESC LIMIT 100`).all(tech.id, req.user.id);
  }
  res.json({ department_id: tech.id, rows });
});

r.post('/tech/tickets', auth, async (req, res) => {
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
  const tech = await activeTechDept(req);
  if (!tech) return unavailableModule(res);
  if ((req.query.dept || (req.body || {}).department_id) && !canAccessDept(req.user, tech.id)) {
    return res.status(403).json({ error: 'No access to Technical tickets' });
  }
  const body = req.body || {};
  const title = String(body.title || '').trim();
  const location = String(body.location || '').trim();
  const description = String(body.description || '').trim();
  const assetCode = String(body.asset_code || '').trim();
  const priority = PRIORITIES.includes(body.priority) ? body.priority : 'normal';
  if (!title || title.length > 200 || !location || location.length > 120 || description.length > 2000 || assetCode.length > 80) {
    return res.status(400).json({ error: 'Enter a fault title, location, and optional description or asset code within limits' });
  }

  let assignedTo = body.assigned_to ? Number(body.assigned_to) : null;
  if (assignedTo !== null) {
    if (!canManageDept(req.user, tech.id)) return res.status(403).json({ error: 'Only Technical supervisors can assign a specific technician' });
    const techUser = await db.prepare("SELECT id FROM users WHERE id=? AND department_id=? AND active=1 AND role<>'auditor'").get(assignedTo, tech.id);
    if (!techUser) return res.status(400).json({ error: 'Assignee must be an active Technical employee' });
  } else {
    const sup = await db.prepare(`SELECT id FROM users WHERE department_id=? AND active=1 AND role IN ('supervisor','head')
      ORDER BY CASE role WHEN 'supervisor' THEN 0 ELSE 1 END, id LIMIT 1`).get(tech.id);
    assignedTo = sup ? sup.id : null;
  }

  const slaMinutes = SLA_MINUTES[priority];
  const createdAt = now();
  const slaDueAt = new Date(Date.now() + slaMinutes * 60000).toISOString();
  const initialStatus = assignedTo ? 'assigned' : 'received';
  const taskTitle = `[Ticket] ${title}`.slice(0, 200);
  const taskDesc = [`Location: ${location}`, assetCode ? `Asset: ${assetCode}` : '', description].filter(Boolean).join('\n');

  let ticketId; let taskId;
  await db.transaction(async () => {
    const taskInfo = await db.prepare(`INSERT INTO tasks
      (title,description,department_id,assigner_id,assignee_id,priority,due_at,custom,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,'{}',?,?)`)
      .run(taskTitle, taskDesc || null, tech.id, req.user.id, assignedTo, priority, slaDueAt, createdAt, createdAt);
    taskId = taskInfo.lastInsertRowid;
    await db.prepare('INSERT INTO task_events (task_id,user_id,type,from_status,to_status,progress,note,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(taskId, req.user.id, 'created', null, 'not_started', 0, `Fault ticket raised (${location})`, createdAt);
    const ticketInfo = await db.prepare(`INSERT INTO tech_tickets
      (department_id,requester_id,asset_code,location,title,description,priority,sla_minutes,sla_due_at,status,assigned_to,task_id,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(tech.id, req.user.id, assetCode || null, location, title, description || null, priority, slaMinutes, slaDueAt, initialStatus, assignedTo, taskId, createdAt, createdAt);
    ticketId = ticketInfo.lastInsertRowid;
    await audit(req.user.id, 'tech_ticket_create', 'tech_ticket', ticketId, { priority, sla_minutes: slaMinutes, task_id: taskId });
  })();

  const [task] = await db.prepare(`SELECT t.*, a.full_name AS assignee_name, s.full_name AS assigner_name
    FROM tasks t LEFT JOIN users a ON a.id=t.assignee_id LEFT JOIN users s ON s.id=t.assigner_id WHERE t.id=?`).all(taskId);
  if (task) task.custom = JSON.parse(task.custom || '{}');
  await emitTaskUpdate(tech.id, task);
  emitDept(tech.id, 'live:update', { department_id: tech.id });
  emitOrg('ticket:update', { id: ticketId, department_id: tech.id });
  if (assignedTo) emitDept(tech.id, 'notify', { user_id: assignedTo, text: `New fault ticket: ${title}` });
  res.status(201).json(await db.prepare(`${selectTicket} WHERE tk.id=?`).get(ticketId));
});

r.post('/tech/tickets/:id/status', auth, async (req, res) => {
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
  const ticket = await db.prepare('SELECT * FROM tech_tickets WHERE id=?').get(req.params.id);
  if (!ticket) return res.status(404).json({ error: 'Ticket not found' });
  if (!canAccessDept(req.user, ticket.department_id)) return res.status(403).json({ error: 'No access to this ticket' });
  if (!await departmentHasModule(ticket.department_id, 'technical')) return res.status(404).json({ error: 'Technical module is not enabled for this department', code: 'department_module_disabled' });
  const isMgr = canManageDept(req.user, ticket.department_id);
  if (!isMgr && req.user.id !== ticket.assigned_to) {
    return res.status(403).json({ error: 'Only the assigned technician or Technical supervisor can update ticket status' });
  }
  const body = req.body || {};
  const nextStatus = String(body.status || '').trim();
  if (!['assigned', 'on_the_way', 'working', 'fixed', 'closed'].includes(nextStatus)) {
    return res.status(400).json({ error: 'Invalid ticket status' });
  }
  if (nextStatus === 'closed' && !isMgr) {
    return res.status(403).json({ error: 'Only a supervisor or head can close a ticket without requester rating' });
  }
  let assignedTo = ticket.assigned_to;
  if (body.assigned_to !== undefined) {
    if (!isMgr) return res.status(403).json({ error: 'Only a Technical supervisor can reassign tickets' });
    const u = await db.prepare("SELECT id FROM users WHERE id=? AND department_id=? AND active=1 AND role<>'auditor'").get(Number(body.assigned_to), ticket.department_id);
    if (!u) return res.status(400).json({ error: 'Assignee must be an active Technical employee' });
    assignedTo = u.id;
  }

  const ts = now();
  await db.transaction(async () => {
    await db.prepare('UPDATE tech_tickets SET status=?, assigned_to=?, updated_at=? WHERE id=?').run(nextStatus, assignedTo, ts, ticket.id);
    if (ticket.task_id) {
      const task = await db.prepare('SELECT * FROM tasks WHERE id=?').get(ticket.task_id);
      if (task) {
        let tStatus = task.status; let tProg = task.progress; let timer = task.timer_started_at;
        let completed = task.completed_at; let evType = 'progress';
        if (nextStatus === 'on_the_way' || nextStatus === 'working') {
          tStatus = 'in_progress'; timer = timer || ts; tProg = nextStatus === 'on_the_way' ? Math.max(15, tProg) : Math.max(40, tProg); evType = 'start';
        } else if (nextStatus === 'fixed') {
          tStatus = 'review'; tProg = 100; timer = null; evType = 'review';
        } else if (nextStatus === 'closed') {
          tStatus = 'done'; tProg = 100; timer = null; completed = completed || ts; evType = 'done';
        }
        await db.prepare('UPDATE tasks SET status=?, progress=?, assignee_id=?, timer_started_at=?, completed_at=?, updated_at=? WHERE id=?')
          .run(tStatus, tProg, assignedTo, timer, completed, ts, task.id);
        await db.prepare('INSERT INTO task_events (task_id,user_id,type,from_status,to_status,progress,note,created_at) VALUES (?,?,?,?,?,?,?,?)')
          .run(task.id, req.user.id, evType, task.status, tStatus, tProg, `Ticket status: ${nextStatus}`, ts);
      }
    }
    await audit(req.user.id, 'tech_ticket_status', 'tech_ticket', ticket.id, { from: ticket.status, to: nextStatus });
  })();

  emitDept(ticket.department_id, 'live:update', { department_id: ticket.department_id });
  emitOrg('ticket:update', { id: ticket.id, department_id: ticket.department_id });
  emitOrg('notify', { user_id: ticket.requester_id, text: `Ticket "${ticket.title}" is now ${nextStatus.replace(/_/g, ' ')}` });
  res.json(await db.prepare(`${selectTicket} WHERE tk.id=?`).get(ticket.id));
});

r.post('/tech/tickets/:id/feedback', auth, async (req, res) => {
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors cannot submit feedback' });
  const ticket = await db.prepare('SELECT * FROM tech_tickets WHERE id=?').get(req.params.id);
  if (!ticket) return res.status(404).json({ error: 'Ticket not found' });
  if (ticket.requester_id !== req.user.id) return res.status(403).json({ error: 'Only the requester can rate this fix' });
  if (!await departmentHasModule(ticket.department_id, 'technical')) return res.status(404).json({ error: 'Technical module is not enabled for this department', code: 'department_module_disabled' });
  if (!['fixed', 'closed'].includes(ticket.status)) return res.status(409).json({ error: 'Ticket must be marked fixed before rating' });
  const rating = Number((req.body || {}).rating);
  const comment = String((req.body || {}).comment || '').trim();
  if (!Number.isInteger(rating) || rating < 1 || rating > 5 || comment.length > 1000) {
    return res.status(400).json({ error: 'Give a rating from 1 to 5 and optional comment up to 1,000 characters' });
  }

  const ts = now();
  const reopened = rating <= 2;
  const nextStatus = reopened ? 'reopened' : 'closed';
  await db.transaction(async () => {
    await db.prepare('UPDATE tech_tickets SET rating=?, feedback_comment=?, rated_at=?, status=?, updated_at=? WHERE id=?')
      .run(rating, comment || null, ts, nextStatus, ts, ticket.id);
    if (ticket.task_id) {
      const task = await db.prepare('SELECT * FROM tasks WHERE id=?').get(ticket.task_id);
      if (task) {
        const nextTaskStatus = reopened ? 'paused' : 'done';
        await db.prepare('UPDATE tasks SET status=?, progress=?, timer_started_at=NULL, completed_at=?, updated_at=? WHERE id=?')
          .run(nextTaskStatus, reopened ? Math.min(80, task.progress) : 100, reopened ? null : (task.completed_at || ts), ts, task.id);
        await db.prepare('INSERT INTO task_events (task_id,user_id,type,from_status,to_status,progress,note,created_at) VALUES (?,?,?,?,?,?,?,?)')
          .run(task.id, req.user.id, reopened ? 'reopen' : 'done', task.status, nextTaskStatus, reopened ? Math.min(80, task.progress) : 100,
            `Requester rating ${rating}/5${comment ? ': ' + comment : ''}`, ts);
      }
    }
    await audit(req.user.id, 'tech_ticket_feedback', 'tech_ticket', ticket.id, { rating, reopened });
  })();

  if (reopened) {
    const head = await db.prepare("SELECT id FROM users WHERE department_id=? AND active=1 AND role IN ('head','supervisor') ORDER BY CASE role WHEN 'head' THEN 0 ELSE 1 END LIMIT 1").get(ticket.department_id);
    if (head) emitDept(ticket.department_id, 'notify', { user_id: head.id, text: `Low rating (${rating}/5) reopened ticket #${ticket.id}: ${ticket.title}` });
  }
  emitDept(ticket.department_id, 'live:update', { department_id: ticket.department_id });
  emitOrg('ticket:update', { id: ticket.id, department_id: ticket.department_id });
  res.json(await db.prepare(`${selectTicket} WHERE tk.id=?`).get(ticket.id));
});

r.post('/tech/tickets/check-sla', auth, async (req, res) => {
  const tech = await activeTechDept(req);
  if (!tech) return unavailableModule(res);
  if (!canManageDept(req.user, tech.id)) return res.status(403).json({ error: 'Only Technical supervisors or head can run SLA escalation' });
  const ts = now();
  const overdue = await db.prepare(`SELECT id, title FROM tech_tickets
    WHERE department_id=? AND status NOT IN ('fixed','closed') AND escalated_at IS NULL AND sla_due_at < ?`).all(tech.id, ts);
  await db.transaction(async () => {
    for (const tk of overdue) {
      await db.prepare('UPDATE tech_tickets SET escalated_at=?, updated_at=? WHERE id=?').run(ts, ts, tk.id);
      await audit(req.user.id, 'tech_sla_escalate', 'tech_ticket', tk.id, { escalated_at: ts });
    }
  })();
  if (overdue.length) {
    const head = await db.prepare("SELECT id FROM users WHERE department_id=? AND active=1 AND role='head' LIMIT 1").get(tech.id);
    if (head) emitDept(tech.id, 'notify', { user_id: head.id, text: `${overdue.length} Technical ticket(s) breached SLA and escalated` });
    emitOrg('ticket:update', { department_id: tech.id });
  }
  res.json({ escalated_count: overdue.length, escalated_ids: overdue.map((x) => x.id) });
});

// ---------------- Preventive Maintenance Schedules ----------------
r.get('/tech/pm', auth, async (req, res) => {
  const tech = await activeTechDept(req);
  if (!tech) return emptyOrUnavailable(req, res);
  if (!canAccessDept(req.user, tech.id)) return res.status(403).json({ error: 'No access to Technical PM schedules' });
  const rows = await db.prepare(`SELECT p.*, u.full_name AS assignee_name
    FROM tech_pm_schedules p LEFT JOIN users u ON u.id=p.assignee_id
    WHERE p.department_id=? AND p.active=1 ORDER BY p.next_run_date ASC, p.id DESC`).all(tech.id);
  res.json({ department_id: tech.id, rows });
});

r.post('/tech/pm', auth, async (req, res) => {
  const tech = await activeTechDept(req);
  if (!tech) return unavailableModule(res);
  if (!canManageDept(req.user, tech.id)) return res.status(403).json({ error: 'Only Technical supervisors, head or owner can create PM schedules' });
  const body = req.body || {};
  const assetName = String(body.asset_name || '').trim();
  const assetCode = String(body.asset_code || '').trim();
  const location = String(body.location || '').trim();
  const checklist = String(body.checklist || '').trim();
  const frequency = String(body.frequency || '').trim().toLowerCase();
  const nextRunDate = String(body.next_run_date || todayLocal()).trim();
  const assigneeId = body.assignee_id ? Number(body.assignee_id) : null;
  if (!assetName || assetName.length > 120 || !FREQUENCIES.has(frequency) || !validDate(nextRunDate) || assetCode.length > 60 || location.length > 120 || checklist.length > 1000) {
    return res.status(400).json({ error: 'Enter asset name, frequency (daily/weekly/monthly), and valid next run date' });
  }
  if (assigneeId !== null) {
    const u = await db.prepare("SELECT id FROM users WHERE id=? AND department_id=? AND active=1 AND role<>'auditor'").get(assigneeId, tech.id);
    if (!u) return res.status(400).json({ error: 'Assignee must be an active Technical employee' });
  }
  const at = now();
  const info = await db.prepare(`INSERT INTO tech_pm_schedules
    (department_id,asset_name,asset_code,location,checklist,frequency,next_run_date,assignee_id,active,created_by,created_at)
    VALUES (?,?,?,?,?,?,?,?,1,?,?)`)
    .run(tech.id, assetName, assetCode || null, location || null, checklist || null, frequency, nextRunDate, assigneeId, req.user.id, at);
  await audit(req.user.id, 'tech_pm_create', 'tech_pm_schedule', info.lastInsertRowid, { asset_name: assetName, frequency });
  const row = await db.prepare('SELECT p.*, u.full_name AS assignee_name FROM tech_pm_schedules p LEFT JOIN users u ON u.id=p.assignee_id WHERE p.id=?').get(info.lastInsertRowid);
  emitDept(tech.id, 'pm:update', { department_id: tech.id });
  res.status(201).json(row);
});

r.post('/tech/pm/run', auth, async (req, res) => {
  const tech = await activeTechDept(req);
  if (!tech) return unavailableModule(res);
  if (!canManageDept(req.user, tech.id)) return res.status(403).json({ error: 'Only Technical supervisors, head or owner can run PM schedules' });
  const today = todayLocal();
  const due = await db.prepare('SELECT * FROM tech_pm_schedules WHERE department_id=? AND active=1 AND next_run_date<=?').all(tech.id, today);
  const ts = now();
  const createdTaskIds = [];
  const nextStepDays = { daily: 1, weekly: 7, monthly: 30 };

  await db.transaction(async () => {
    for (const pm of due) {
      const title = `[PM] ${pm.asset_name}${pm.location ? ' - ' + pm.location : ''}`.slice(0, 200);
      const desc = [pm.asset_code ? `Asset: ${pm.asset_code}` : '', pm.checklist || ''].filter(Boolean).join('\n');
      const taskInfo = await db.prepare(`INSERT INTO tasks
        (title,description,department_id,assigner_id,assignee_id,priority,custom,created_at,updated_at)
        VALUES (?,?,?,?,?,'normal','{}',?,?)`)
        .run(title, desc || null, tech.id, req.user.id, pm.assignee_id || req.user.id, ts, ts);
      const taskId = taskInfo.lastInsertRowid;
      await db.prepare('INSERT INTO task_events (task_id,user_id,type,from_status,to_status,progress,note,created_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(taskId, req.user.id, 'created', null, 'not_started', 0, `Preventive maintenance (${pm.frequency})`, ts);
      const nextDate = addDays(today, nextStepDays[pm.frequency] || 7);
      await db.prepare('UPDATE tech_pm_schedules SET next_run_date=?, last_task_id=?, last_run_at=? WHERE id=?')
        .run(nextDate, taskId, ts, pm.id);
      await audit(req.user.id, 'tech_pm_run', 'tech_pm_schedule', pm.id, { task_id: taskId, next_run_date: nextDate });
      createdTaskIds.push(taskId);
    }
  })();

  if (createdTaskIds.length) {
    emitDept(tech.id, 'live:update', { department_id: tech.id });
    emitDept(tech.id, 'pm:update', { department_id: tech.id });
  }
  res.json({ created_count: createdTaskIds.length, task_ids: createdTaskIds });
});

module.exports = r;
