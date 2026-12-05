// Department chat boards (WhatsApp-style) with typed messages, notice acknowledgement and message -> task.
const asyncRouter = require('../async-router');
const { db, now, audit } = require('../db');
const { idempotent } = require('../idempotency');
const { auth, canAccessDept, canManageDept, seesAllDepts } = require('../auth');
const { emitDept, emitOrg } = require('../realtime');
const { createTask } = require('./tasks');

const r = asyncRouter();
const KINDS = ['discussion', 'task', 'query', 'notice', 'status', 'suggestion'];

async function visibleChannels(user) {
  const rows = await db.prepare('SELECT c.*, d.name AS department_name FROM channels c LEFT JOIN departments d ON d.id=c.department_id ORDER BY c.department_id IS NOT NULL, c.id').all();
  return rows.filter((c) => c.department_id === null || canAccessDept(user, c.department_id));
}
const canSeeChannel = (user, ch) => ch && (ch.department_id === null || canAccessDept(user, ch.department_id));

const hydrate = async (m) => ({ ...m, acks: m.kind === 'notice' ? (await db.prepare('SELECT COUNT(*) n FROM notice_acks WHERE message_id=?').get(m.id)).n : undefined });

const selectMsg = `SELECT m.*, u.full_name AS user_name, u.role AS user_role, t.status AS task_status, t.progress AS task_progress, t.title AS task_title
  FROM messages m JOIN users u ON u.id=m.user_id LEFT JOIN tasks t ON t.id=m.task_id`;

r.get('/channels', auth, async (req, res) => res.json(await visibleChannels(req.user)));

r.get('/channels/:id/messages', auth, async (req, res) => {
  const ch = await db.prepare('SELECT * FROM channels WHERE id=?').get(req.params.id);
  if (!canSeeChannel(req.user, ch)) return res.status(403).json({ error: 'No access' });
  const before = Number(req.query.before || 9e15);
  const kind = req.query.kind;
  const rows = (await db.prepare(`${selectMsg} WHERE m.channel_id=? AND m.id<? ${kind ? 'AND m.kind=?' : ''} ORDER BY m.id DESC LIMIT 60`)
    .all(...(kind ? [ch.id, before, kind] : [ch.id, before]))).reverse();
  const mine = new Set((await db.prepare('SELECT message_id FROM notice_acks WHERE user_id=?').all(req.user.id)).map((x) => x.message_id));
  res.json(await Promise.all(rows.map(async (m) => ({ ...await hydrate(m), acked: mine.has(m.id) }))));
});

r.post('/channels/:id/messages', auth, idempotent(async (req, res) => {
  const ch = await db.prepare('SELECT * FROM channels WHERE id=?').get(req.params.id);
  if (!canSeeChannel(req.user, ch)) return res.status(403).json({ error: 'No access' });
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
  const b = req.body || {};
  const kind = KINDS.includes(b.kind) ? b.kind : 'discussion';
  const body = String(b.body || '').trim();
  if (!body) return res.status(400).json({ error: 'Message is empty' });
  if (body.length > 4000) return res.status(400).json({ error: 'Message must be 4,000 characters or fewer' });
  const deptId = ch.department_id || req.user.department_id;
  const isMgr = ch.department_id ? canManageDept(req.user, ch.department_id) : ['owner', 'head'].includes(req.user.role);
  if (kind === 'notice' && !isMgr) return res.status(403).json({ error: 'Only a supervisor, head or owner can post notices' });
  let taskId = null;
  if (kind === 'task') {
    if (!isMgr) return res.status(403).json({ error: 'Only a supervisor, head or owner can assign tasks' });
    try {
      const t = await createTask(req.user, { title: body, department_id: deptId, assignee_id: b.assignee_id, due_at: b.due_at, priority: b.priority }, { relax: true });
      taskId = t.id;
    } catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
  }
  const info = await db.prepare('INSERT INTO messages (channel_id,user_id,kind,body,task_id,reply_to,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(ch.id, req.user.id, kind, body, taskId, b.reply_to || null, now());
  if (taskId) await db.prepare('UPDATE tasks SET source_message_id=? WHERE id=?').run(info.lastInsertRowid, taskId);
  const msg = await hydrate(await db.prepare(`${selectMsg} WHERE m.id=?`).get(info.lastInsertRowid));
  if (ch.department_id) emitDept(ch.department_id, 'message:new', msg); else emitOrg('message:new', msg);
  res.status(201).json(msg);
}));

r.post('/messages/:id/ack', auth, async (req, res) => {
  const m = await db.prepare('SELECT m.*, c.department_id AS dept FROM messages m JOIN channels c ON c.id=m.channel_id WHERE m.id=?').get(req.params.id);
  if (!m || m.kind !== 'notice') return res.status(404).json({ error: 'Notice not found' });
  if (m.dept && !canAccessDept(req.user, m.dept)) return res.status(403).json({ error: 'No access' });
  await db.prepare('INSERT OR IGNORE INTO notice_acks (message_id,user_id,acked_at) VALUES (?,?,?)').run(m.id, req.user.id, now());
  const n = (await db.prepare('SELECT COUNT(*) n FROM notice_acks WHERE message_id=?').get(m.id)).n;
  const evt = { message_id: m.id, acks: n };
  if (m.dept) emitDept(m.dept, 'notice:ack', evt); else emitOrg('notice:ack', evt);
  res.json(evt);
});

// Who has / has not acknowledged a notice (for the sender).
r.get('/messages/:id/acks', auth, async (req, res) => {
  const m = await db.prepare('SELECT m.*, c.department_id AS dept FROM messages m JOIN channels c ON c.id=m.channel_id WHERE m.id=?').get(req.params.id);
  if (!m || m.kind !== 'notice') return res.status(404).json({ error: 'Notice not found' });
  if (m.user_id !== req.user.id && !(m.dept ? canManageDept(req.user, m.dept) : req.user.role === 'owner')) return res.status(403).json({ error: 'Not allowed' });
  const audience = await db.prepare(`SELECT id, full_name FROM users WHERE active=1 AND ${m.dept ? 'department_id=?' : '1=1'} AND id!=?`).all(...(m.dept ? [m.dept, m.user_id] : [m.user_id]));
  const acked = new Set((await db.prepare('SELECT user_id FROM notice_acks WHERE message_id=?').all(m.id)).map((x) => x.user_id));
  res.json({ seen: audience.filter((u) => acked.has(u.id)), pending: audience.filter((u) => !acked.has(u.id)) });
});

// Turn any message into a tracked task (long-press in the UI).
r.post('/messages/:id/to-task', auth, async (req, res) => {
  const m = await db.prepare('SELECT m.*, c.department_id AS dept FROM messages m JOIN channels c ON c.id=m.channel_id WHERE m.id=?').get(req.params.id);
  if (!m) return res.status(404).json({ error: 'Message not found' });
  const dept = m.dept || req.user.department_id;
  if (!canManageDept(req.user, dept)) return res.status(403).json({ error: 'Only a supervisor, head or owner can create tasks' });
  if (m.task_id) return res.status(400).json({ error: 'This message already has a task' });
  try {
    const t = await createTask(req.user, { title: (req.body.title || m.body).slice(0, 200), description: m.body, department_id: dept, assignee_id: req.body.assignee_id, due_at: req.body.due_at, priority: req.body.priority }, { source_message_id: m.id, relax: true });
    await db.prepare('UPDATE messages SET task_id=? WHERE id=?').run(t.id, m.id);
    await audit(req.user.id, 'message_to_task', 'message', m.id, { task: t.id });
    res.status(201).json(t);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

module.exports = r;
