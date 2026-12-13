// Task engine: assign, start/pause/block/progress/review/done, event timeline, live board.
const asyncRouter = require('../async-router');
const { db, now, audit } = require('../db');
const { idempotent } = require('../idempotency');
const { auth, isManager, canAccessDept, canManageDept, seesAllDepts } = require('../auth');
const { loadDefs, validate, fieldCanView, fieldCanEdit } = require('../custom');
const { attachFieldFiles } = require('../custom-field-file-records');
const { emitDept, emitTaskUpdate, isOnline } = require('../realtime');
const { todayLocal, dayRange } = require('../time');

const r = asyncRouter();
const PRIORITIES = ['urgent', 'high', 'normal', 'low'];
const IDLE_MINUTES = Number(process.env.IDLE_MINUTES || 30);

const parseTask = (t) => t && ({ ...t, custom: JSON.parse(t.custom || '{}') });
const secondsSince = (iso) => Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));

async function taskQuery(where, args, user = null) {
  const tasks = (await db.prepare(`
    SELECT t.*, a.full_name AS assignee_name, s.full_name AS assigner_name, tr.name AS trade_name
    FROM tasks t
    LEFT JOIN users a ON a.id = t.assignee_id
    LEFT JOIN users s ON s.id = t.assigner_id
    LEFT JOIN trades tr ON tr.id = t.trade_id
    WHERE ${where} ORDER BY
      CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, t.due_at IS NULL, t.due_at, t.id DESC
  `).all(...args)).map(parseTask);
  if (!user) return tasks;
  const definitions = new Map();
  for (const task of tasks) {
    if (!definitions.has(task.department_id)) definitions.set(task.department_id, await loadDefs({ deptId: task.department_id, scope: 'task' }));
    task.custom = visibleTaskData(user, definitions.get(task.department_id), task.custom);
  }
  return tasks;
}

function visibleTaskData(user, definitions, data) {
  return Object.fromEntries(Object.entries(data || {}).filter(([key]) => {
    const definition = definitions.find((field) => field.key === key);
    return !definition || fieldCanView(user, definition);
  }));
}

async function validateTaskCustom(user, departmentId, input, previous = {}, relax = false) {
  const definitions = await loadDefs({ deptId: departmentId, scope: 'task' });
  const values = input && typeof input === 'object' && !Array.isArray(input) ? { ...input } : {};
  for (const field of definitions) {
    if (!fieldCanEdit(user, field) && Object.hasOwn(values, field.key)
      && JSON.stringify(values[field.key]) !== JSON.stringify(previous[field.key])) {
      throw httpErr(403, `You cannot edit the ${field.label} field`);
    }
    if (!fieldCanEdit(user, field)) delete values[field.key];
  }
  return validate(definitions, values, { previous, relax, role: user.role, userId: user.id });
}

async function addEvent(taskId, userId, type, fromStatus, toStatus, progress, note) {
  await db.prepare('INSERT INTO task_events (task_id,user_id,type,from_status,to_status,progress,note,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(taskId, userId, type, fromStatus, toStatus, progress, note || null, now());
}

async function push(deptId, taskId, user) {
  const [t] = await taskQuery('t.id=?', [taskId], user);
  await emitTaskUpdate(deptId, t);
  emitDept(deptId, 'live:update', { department_id: deptId });
  return t;
}

// ---------- create ----------
async function createTask(user, b, extra = {}) {
  const deptId = Number(b.department_id || user.department_id);
  if (!canAccessDept(user, deptId)) throw httpErr(403, 'No access to this department');
  const title = String(b.title || '').trim();
  const description = String(b.description || '');
  if (!title) throw httpErr(400, 'title required');
  if (title.length > 200 || description.length > 5000) throw httpErr(400, 'Task title or description is too long');
  let assignee = b.assignee_id ? Number(b.assignee_id) : user.id;
  const au = await db.prepare('SELECT id, department_id, role FROM users WHERE id=? AND active=1').get(assignee);
  if (!au) throw httpErr(400, 'Assignee must be an active employee of this department');
  if (au.role === 'auditor') throw httpErr(400, 'Auditors cannot be assigned tasks');
  if (au.department_id !== deptId) throw httpErr(400, 'Assignee must be an active employee of this department');
  if (assignee !== user.id && !canManageDept(user, deptId)) throw httpErr(403, 'Only a supervisor, head or owner can assign work to others');
  const v = await validateTaskCustom(user, deptId, b.custom, {}, !!extra.relax);
  if (!v.ok) throw httpErr(400, v.errors.join('; '));
  const priority = PRIORITIES.includes(b.priority) ? b.priority : 'normal';
  const t = now();
  let taskId;
  await db.transaction(async () => {
    const info = await db.prepare(`INSERT INTO tasks (title,description,department_id,assigner_id,assignee_id,trade_id,priority,due_at,est_minutes,custom,source_message_id,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(title, description || null, deptId, user.id, assignee, b.trade_id || null, priority, b.due_at || null, b.est_minutes || null,
        JSON.stringify(v.data), extra.source_message_id || null, t, t);
    taskId = info.lastInsertRowid;
    await attachFieldFiles({
      scope: 'task', departmentId: deptId, entityId: taskId, data: v.data,
      definitions: await loadDefs({ deptId, scope: 'task' }), userId: user.id,
    });
    await addEvent(taskId, user.id, 'created', null, 'not_started', 0, null);
    await audit(user.id, 'create', 'task', taskId, { assignee });
  })();
  emitDept(deptId, 'notify', { user_id: assignee, text: `New task: ${title}` });
  return await push(deptId, taskId, user);
}
const httpErr = (status, message) => Object.assign(new Error(message), { status });

r.get('/tasks', auth, async (req, res) => {
  const where = ['1=1']; const args = [];
  const dept = req.query.dept ? Number(req.query.dept) : null;
  if (!seesAllDepts(req.user)) { where.push('t.department_id=?'); args.push(req.user.department_id); }
  else if (dept) { where.push('t.department_id=?'); args.push(dept); }
  if (req.query.assignee) { where.push('t.assignee_id=?'); args.push(req.query.assignee === 'me' ? req.user.id : Number(req.query.assignee)); }
  if (req.query.status) { where.push('t.status=?'); args.push(req.query.status); }
  if (req.query.open === '1') where.push("t.status != 'done'");
  // Field workers only see their own tasks.
  if (req.user.role === 'field') { where.push('t.assignee_id=?'); args.push(req.user.id); }
  res.json(await taskQuery(where.join(' AND '), args, req.user));
});

r.post('/tasks', auth, async (req, res) => {
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
  try { res.status(201).json(await createTask(req.user, req.body || {})); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

r.get('/tasks/:id', auth, async (req, res) => {
  const [t] = await taskQuery('t.id=?', [req.params.id], req.user);
  if (!t) return res.status(404).json({ error: 'Not found' });
  if (!canAccessDept(req.user, t.department_id)) return res.status(403).json({ error: 'No access' });
  if (req.user.role === 'field' && t.assignee_id !== req.user.id) return res.status(404).json({ error: 'Not found' });
  const events = await db.prepare(`SELECT e.*, u.full_name AS user_name FROM task_events e LEFT JOIN users u ON u.id=e.user_id WHERE e.task_id=? ORDER BY e.id`).all(t.id);
  res.json({ ...t, live_seconds: liveSeconds(t), events });
});

const liveSeconds = (t) => t.spent_seconds + (t.timer_started_at ? secondsSince(t.timer_started_at) : 0);

// ---------- actions ----------
function stopTimer(t) {
  return t.timer_started_at ? t.spent_seconds + secondsSince(t.timer_started_at) : t.spent_seconds;
}

r.post('/tasks/:id/action', auth, (req, res, next) => {
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
  next();
}, idempotent(async (req, res) => {
  const t = await db.prepare('SELECT * FROM tasks WHERE id=?').get(req.params.id);
  if (!t) return res.status(404).json({ error: 'Not found' });
  const u = req.user;
  const manager = canManageDept(u, t.department_id);
  if (u.id !== t.assignee_id && !manager) return res.status(403).json({ error: 'Only the assignee or a supervisor can update this task' });
  const { action, note } = req.body || {};
  const progress = req.body.progress !== undefined ? Math.max(0, Math.min(100, Math.round(Number(req.body.progress)))) : null;
  const ts = now();
  let status = t.status; let prog = t.progress; let spent = t.spent_seconds; let timer = t.timer_started_at;
  let blocked = t.blocked_reason; let completed = t.completed_at;

  if (t.status === 'done' && action !== 'reopen') return res.status(400).json({ error: 'Task is already done. Reopen it first.' });

  switch (action) {
    case 'start': {
      // One active task per person: pause whatever else is running.
      const running = await db.prepare("SELECT * FROM tasks WHERE assignee_id=? AND status='in_progress' AND id!=?").all(t.assignee_id, t.id);
      for (const o of running) {
        await db.prepare("UPDATE tasks SET status='paused', spent_seconds=?, timer_started_at=NULL, updated_at=? WHERE id=?").run(stopTimer(o), ts, o.id);
        await addEvent(o.id, u.id, 'pause', 'in_progress', 'paused', o.progress, 'Auto-paused: another task started');
        await push(o.department_id, o.id);
      }
      status = 'in_progress'; timer = ts; blocked = null; break;
    }
    case 'pause': spent = stopTimer(t); timer = null; status = 'paused'; break;
    case 'block':
      if (!note || !String(note).trim()) return res.status(400).json({ error: 'Tell us why the task is blocked (note required)' });
      if (String(note).length > 1000) return res.status(400).json({ error: 'Block reason is too long' });
      spent = stopTimer(t); timer = null; status = 'blocked'; blocked = String(note).trim(); break;
    case 'progress':
      if (progress === null) return res.status(400).json({ error: 'progress required' });
      prog = progress; if (status === 'not_started') { status = 'in_progress'; timer = ts; } break;
    case 'review': spent = stopTimer(t); timer = null; status = 'review'; prog = 100; break;
    case 'done': {
      // Workers send work for review; supervisors (or self-assigned tasks) close it directly.
      const direct = manager || t.assigner_id === t.assignee_id;
      spent = stopTimer(t); timer = null; prog = 100;
      if (direct) { status = 'done'; completed = ts; } else status = 'review';
      break;
    }
    case 'reopen':
      if (!manager) return res.status(403).json({ error: 'Only a supervisor can reopen' });
      status = 'paused'; completed = null; timer = null; break;
    default: return res.status(400).json({ error: 'Unknown action' });
  }

  await db.prepare(`UPDATE tasks SET status=?, progress=?, spent_seconds=?, timer_started_at=?, blocked_reason=?, completed_at=?, updated_at=? WHERE id=?`)
    .run(status, prog, spent, timer, blocked, completed, ts, t.id);
  await addEvent(t.id, u.id, action, t.status, status, prog, note);
  await audit(u.id, action, 'task', t.id);
  res.json(await push(t.department_id, t.id, u));
}));

r.put('/tasks/:id', auth, async (req, res) => {
  const t = await db.prepare('SELECT * FROM tasks WHERE id=?').get(req.params.id);
  if (!t) return res.status(404).json({ error: 'Not found' });
  if (!canManageDept(req.user, t.department_id)) return res.status(403).json({ error: 'Only a supervisor, head or owner can edit tasks' });
  const b = req.body || {};
  const title = b.title === undefined ? t.title : String(b.title).trim();
  const description = b.description === undefined ? (t.description || '') : String(b.description);
  if (!title || title.length > 200 || description.length > 5000) return res.status(400).json({ error: 'Task title or description is invalid or too long' });
  const previous = JSON.parse(t.custom || '{}');
  const v = b.custom !== undefined ? await validateTaskCustom(req.user, t.department_id, b.custom, previous) : { ok: true, data: previous };
  if (!v.ok) return res.status(400).json({ error: v.errors.join('; ') });
  const assignee = b.assignee_id ? Number(b.assignee_id) : t.assignee_id;
  if (b.assignee_id) {
    const target = await db.prepare('SELECT role FROM users WHERE id=?').get(assignee);
    if (target && target.role === 'auditor') return res.status(400).json({ error: 'Auditors cannot be assigned tasks' });
  }
  await db.transaction(async () => {
    await db.prepare('UPDATE tasks SET title=?, description=?, assignee_id=?, trade_id=?, priority=?, due_at=?, est_minutes=?, custom=?, updated_at=? WHERE id=?')
      .run(title, description || null, assignee, b.trade_id ?? t.trade_id,
        PRIORITIES.includes(b.priority) ? b.priority : t.priority, b.due_at ?? t.due_at, b.est_minutes ?? t.est_minutes, JSON.stringify(v.data), now(), t.id);
    await attachFieldFiles({
      scope: 'task', departmentId: t.department_id, entityId: t.id, data: v.data,
      definitions: await loadDefs({ deptId: t.department_id, scope: 'task' }), userId: req.user.id,
    });
    if (assignee !== t.assignee_id) await addEvent(t.id, req.user.id, 'reassigned', t.status, t.status, t.progress, `Reassigned to user ${assignee}`);
    await audit(req.user.id, 'update', 'task', t.id);
  })();
  res.json(await push(t.department_id, t.id, req.user));
});

// ---------- live board ----------
r.get('/live', auth, async (req, res) => {
  if (req.user.role === 'field') return res.status(403).json({ error: 'Not allowed' });
  const dept = Number(req.query.dept || req.user.department_id);
  if (!canAccessDept(req.user, dept)) return res.status(403).json({ error: 'No access' });
  const people = await db.prepare("SELECT u.id, u.full_name, u.role, tr.name AS trade FROM users u LEFT JOIN trades tr ON tr.id=u.trade_id WHERE u.department_id=? AND u.active=1 AND u.role IN ('supervisor','staff','field') ORDER BY u.full_name").all(dept);
  const out = await Promise.all(people.map(async (p) => {
    const open = await db.prepare("SELECT t.*, tr.name AS trade_name FROM tasks t LEFT JOIN trades tr ON tr.id=t.trade_id WHERE t.assignee_id=? AND t.status!='done' ORDER BY (t.status='in_progress') DESC, t.updated_at DESC").all(p.id);
    const current = open.find((t) => t.status === 'in_progress') || open.find((t) => ['paused', 'blocked'].includes(t.status)) || open[0] || null;
    const last = await db.prepare('SELECT created_at FROM task_events WHERE user_id=? ORDER BY id DESC LIMIT 1').get(p.id);
    const idleMin = last ? Math.round(secondsSince(last.created_at) / 60) : null;
    let state = 'idle';
    if (current) state = { in_progress: 'working', paused: 'break', blocked: 'blocked', review: 'review', not_started: 'assigned' }[current.status];
    const overdue = open.filter((t) => t.due_at && Date.parse(t.due_at) < Date.now()).length;
    return {
      ...p, online: isOnline(p.id), state, open_tasks: open.length, overdue,
      current: current && { id: current.id, title: current.title, status: current.status, progress: current.progress, trade: current.trade_name, seconds: liveSeconds(current), est_minutes: current.est_minutes, blocked_reason: current.blocked_reason },
      last_update_minutes: idleMin,
      alert: state === 'working' && idleMin !== null && idleMin >= IDLE_MINUTES ? `No update for ${idleMin} min` : (state === 'blocked' ? 'Blocked' : null),
    };
  }));
  res.json({ idle_threshold_minutes: IDLE_MINUTES, people: out });
});

// Minute-by-minute timeline of one employee for a day.
r.get('/users/:id/timeline', auth, async (req, res) => {
  const u = await db.prepare('SELECT id, full_name, department_id FROM users WHERE id=?').get(req.params.id);
  if (!u) return res.status(404).json({ error: 'Not found' });
  if (!canAccessDept(req.user, u.department_id) || (req.user.role === 'field' && req.user.id !== u.id)) return res.status(403).json({ error: 'No access' });
  const date = String(req.query.date || todayLocal());
  const [from, to] = dayRange(date);
  const events = await db.prepare(`SELECT e.*, t.title FROM task_events e JOIN tasks t ON t.id=e.task_id
    WHERE e.user_id=? AND e.created_at>=? AND e.created_at<? ORDER BY e.id`).all(u.id, from, to);
  res.json({ user: u, date, events });
});

module.exports = r;
module.exports.createTask = createTask;
