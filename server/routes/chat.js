// Department chat boards (WhatsApp-style) with typed messages, notice acknowledgement and message -> task.
const asyncRouter = require('../async-router');
const { db, now, audit } = require('../db');
const { idempotent } = require('../idempotency');
const { auth, canAccessDept, canManageDept, seesAllDepts } = require('../auth');
const { emitDept, emitOrg } = require('../realtime');
const { createTask } = require('./tasks');
const { isMissingAttachmentTable, notReadyError, tablesReady } = require('../chat-attachment-readiness');

const r = asyncRouter();
const KINDS = ['discussion', 'task', 'query', 'notice', 'status', 'suggestion'];
const CLIENT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_PAGE_SIZE = 100;

async function visibleChannels(user) {
  const rows = await db.prepare(`SELECT c.*, d.name AS department_name,
      COALESCE(rc.last_read_message_id,0) AS last_read_message_id,
      (SELECT COUNT(*) FROM messages m
        WHERE m.channel_id=c.id
          AND m.id>COALESCE(rc.last_read_message_id,0)
          AND m.user_id<>?) AS unread_count
    FROM channels c
    LEFT JOIN departments d ON d.id=c.department_id
    LEFT JOIN channel_read_cursors rc ON rc.channel_id=c.id AND rc.user_id=?
    ORDER BY c.department_id IS NOT NULL, c.id`).all(user.id, user.id);
  return rows.filter((c) => c.department_id === null || canAccessDept(user, c.department_id));
}
const canSeeChannel = (user, ch) => ch && (ch.department_id === null || canAccessDept(user, ch.department_id));
const canManageChannel = (user, ch) => ch.department_id
  ? canManageDept(user, ch.department_id)
  : ['owner', 'head'].includes(user.role);

async function messageAttachments(messageId) {
  try {
    return await db.prepare(`SELECT id,kind,mime,size,original_name
      FROM chat_attachments WHERE message_id=? AND scan_status='clean' AND deleted_at IS NULL
      ORDER BY created_at,id`).all(messageId);
  } catch (error) {
    if (isMissingAttachmentTable(error)) return [];
    throw error;
  }
}

const hydrate = async (m, attachmentTablesReady = true) => {
  const { voice_storage_key: _voiceStorageKey, ...message } = m;
  return {
    ...message,
    acks: m.kind === 'notice' ? (await db.prepare('SELECT COUNT(*) n FROM notice_acks WHERE message_id=?').get(m.id)).n : undefined,
    attachments: attachmentTablesReady ? await messageAttachments(m.id) : [],
  };
};

const selectMsg = `SELECT m.*, u.full_name AS user_name, u.role AS user_role,
    t.status AS task_status, t.progress AS task_progress, t.title AS task_title,
    t.assignee_id AS task_assignee_id, t.due_at AS task_due_at, t.priority AS task_priority
  FROM messages m JOIN users u ON u.id=m.user_id LEFT JOIN tasks t ON t.id=m.task_id`;

function messagePayloadMatches(message, body) {
  const kind = KINDS.includes(body.kind) ? body.kind : 'discussion';
  const content = String(body.body || '').trim();
  if (message.kind !== kind || message.body !== content
    || Number(message.reply_to || 0) !== Number(body.reply_to || 0)) return false;
  if (kind !== 'task') return true;
  return Number(message.task_assignee_id || 0) === Number(body.assignee_id || 0)
    && (message.task_due_at || null) === (body.due_at || null)
    && (message.task_priority || 'normal') === (body.priority || 'normal');
}

function attachmentIds(body) {
  const ids = body.attachment_ids === undefined ? [] : body.attachment_ids;
  if (!Array.isArray(ids) || ids.length > 1 || ids.some((id) => typeof id !== 'string' || !CLIENT_ID_RE.test(id))) {
    throw Object.assign(new Error('Choose at most one valid uploaded attachment'), { status: 400 });
  }
  return ids;
}

async function messageAttachmentsMatch(messageId, ids, attachmentTablesReady = true) {
  if (!attachmentTablesReady) {
    if (!ids.length) return true;
    throw notReadyError();
  }
  try {
    const existing = (await db.prepare(`SELECT id FROM chat_attachments
      WHERE message_id=? AND deleted_at IS NULL ORDER BY id`).all(messageId)).map((item) => item.id);
    return existing.length === ids.length && existing.every((id, index) => id === ids[index]);
  } catch (error) {
    if (isMissingAttachmentTable(error) && ids.length === 0) return true;
    if (isMissingAttachmentTable(error)) throw notReadyError();
    throw error;
  }
}

async function linkAttachments(messageId, channelId, userId, ids) {
  if (!ids.length) return;
  for (const id of ids) {
    let linked;
    try {
      linked = await db.prepare(`UPDATE chat_attachments SET message_id=?
        WHERE id=? AND channel_id=? AND uploader_id=? AND scan_status='clean'
          AND deleted_at IS NULL AND message_id IS NULL`).run(messageId, id, channelId, userId);
    } catch (error) {
      if (isMissingAttachmentTable(error)) throw notReadyError();
      throw error;
    }
    if (linked.changes !== 1) {
      throw Object.assign(new Error('Attachment is unavailable or does not belong to this chat board'), { status: 400 });
    }
  }
}

function clientCreatedAt(value) {
  if (value === undefined || value === null || value === '') return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : false;
}

async function validateKnownClientMessage(req, res, next) {
  req.chatAttachmentTablesReady = await tablesReady(db);
  const body = req.body || {};
  if (body.client_id === undefined || body.client_id === null || body.client_id === '') return next();
  if (typeof body.client_id !== 'string' || !CLIENT_ID_RE.test(body.client_id)) {
    return res.status(400).json({ error: 'client_id must be a UUID' });
  }
  const timestamp = clientCreatedAt(body.client_created_at);
  if (timestamp === false) return res.status(400).json({ error: 'client_created_at must be a valid timestamp' });
  let attachments;
  try {
    attachments = attachmentIds(body);
  } catch (error) {
    return res.status(error.status || 400).json({ error: error.message });
  }
  if (!req.chatAttachmentTablesReady && attachments.length) {
    const error = notReadyError();
    return res.status(error.status).json({ error: error.message });
  }

  const channel = await db.prepare('SELECT * FROM channels WHERE id=?').get(req.params.id);
  if (!canSeeChannel(req.user, channel)) return res.status(403).json({ error: 'No access' });
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
  const kind = KINDS.includes(body.kind) ? body.kind : 'discussion';
  if (['notice', 'task'].includes(kind) && !canManageChannel(req.user, channel)) {
    return res.status(403).json({ error: kind === 'notice'
      ? 'Only a supervisor, head or owner can post notices'
      : 'Only a supervisor, head or owner can assign tasks' });
  }

  const existing = await db.prepare(`${selectMsg} WHERE m.channel_id=? AND m.user_id=? AND m.client_id=?`)
    .get(channel.id, req.user.id, body.client_id);
  if (!existing) return next();
  const attachmentTablesReady = req.chatAttachmentTablesReady !== false;
  if (!messagePayloadMatches(existing, body)
    || !(await messageAttachmentsMatch(existing.id, attachments, attachmentTablesReady))) {
    return res.status(409).json({ error: 'client_id was already used for different message content' });
  }

  // Let the idempotency middleware replay and record keyed requests as usual.
  if (req.get('Idempotency-Key')) return next();
  return res.status(200).json(await hydrate(existing, attachmentTablesReady));
}

r.get('/channels', auth, async (req, res) => res.json(await visibleChannels(req.user)));

r.get('/channels/:id/messages', auth, async (req, res) => {
  const ch = await db.prepare('SELECT * FROM channels WHERE id=?').get(req.params.id);
  if (!canSeeChannel(req.user, ch)) return res.status(403).json({ error: 'No access' });
  if (req.query.after !== undefined) {
    const after = Number(req.query.after);
    const requestedLimit = req.query.limit === undefined ? 60 : Number(req.query.limit);
    if (!Number.isSafeInteger(after) || after < 0) return res.status(400).json({ error: 'after must be a non-negative message id' });
    if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) return res.status(400).json({ error: 'limit must be a positive integer' });
    const limit = Math.min(requestedLimit, MAX_PAGE_SIZE);
    const kind = req.query.kind;
    const fetched = await db.prepare(`${selectMsg}
      WHERE m.channel_id=? AND m.id>? ${kind ? 'AND m.kind=?' : ''}
      ORDER BY m.id ASC LIMIT ?`).all(...(kind ? [ch.id, after, kind, limit + 1] : [ch.id, after, limit + 1]));
    const hasMore = fetched.length > limit;
    const rows = fetched.slice(0, limit);
    const mine = new Set((await db.prepare('SELECT message_id FROM notice_acks WHERE user_id=?').all(req.user.id)).map((x) => x.message_id));
    const messages = await Promise.all(rows.map(async (m) => ({ ...await hydrate(m), acked: mine.has(m.id) })));
    return res.json({
      rows: messages,
      has_more: hasMore,
      next_cursor: rows.length ? rows[rows.length - 1].id : after,
    });
  }
  const before = Number(req.query.before || 9e15);
  const kind = req.query.kind;
  const rows = (await db.prepare(`${selectMsg} WHERE m.channel_id=? AND m.id<? ${kind ? 'AND m.kind=?' : ''} ORDER BY m.id DESC LIMIT 60`)
    .all(...(kind ? [ch.id, before, kind] : [ch.id, before]))).reverse();
  const mine = new Set((await db.prepare('SELECT message_id FROM notice_acks WHERE user_id=?').all(req.user.id)).map((x) => x.message_id));
  res.json(await Promise.all(rows.map(async (m) => ({ ...await hydrate(m), acked: mine.has(m.id) }))));
});

async function createMessage(req, res) {
  const ch = await db.prepare('SELECT * FROM channels WHERE id=?').get(req.params.id);
  if (!canSeeChannel(req.user, ch)) return res.status(403).json({ error: 'No access' });
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
  const b = req.body || {};
  const kind = KINDS.includes(b.kind) ? b.kind : 'discussion';
  const body = String(b.body || '').trim();
  let attachments;
  try {
    attachments = attachmentIds(b);
  } catch (error) {
    return res.status(error.status || 400).json({ error: error.message });
  }
  if (!body && !attachments.length) return res.status(400).json({ error: 'Message is empty' });
  if (kind === 'task' && !body) return res.status(400).json({ error: 'Task title is required' });
  if (body.length > 4000) return res.status(400).json({ error: 'Message must be 4,000 characters or fewer' });
  const deptId = ch.department_id || req.user.department_id;
  const isMgr = canManageChannel(req.user, ch);
  if (kind === 'notice' && !isMgr) return res.status(403).json({ error: 'Only a supervisor, head or owner can post notices' });
  if (kind === 'task' && !isMgr) return res.status(403).json({ error: 'Only a supervisor, head or owner can assign tasks' });
  const clientId = b.client_id || null;
  const createdAt = clientCreatedAt(b.client_created_at);
  if (createdAt === false) return res.status(400).json({ error: 'client_created_at must be a valid timestamp' });
  const attachmentTablesReady = req.chatAttachmentTablesReady !== false;
  if (!attachmentTablesReady && attachments.length) {
    const error = notReadyError();
    return res.status(error.status).json({ error: error.message });
  }
  if (clientId) {
    if (typeof clientId !== 'string' || !CLIENT_ID_RE.test(clientId)) return res.status(400).json({ error: 'client_id must be a UUID' });
    const result = await db.transaction(async () => {
      const info = await db.prepare(`INSERT INTO messages
        (channel_id,user_id,kind,body,task_id,reply_to,created_at,client_id,client_created_at)
        VALUES (?,?,?,?,NULL,?,?,?,?) ON CONFLICT DO NOTHING`)
        .run(ch.id, req.user.id, kind, body, b.reply_to || null, now(), clientId, createdAt);
      if (!info.changes) {
        const duplicate = await db.prepare(`${selectMsg} WHERE m.channel_id=? AND m.user_id=? AND m.client_id=?`)
          .get(ch.id, req.user.id, clientId);
        if (!duplicate || !messagePayloadMatches(duplicate, b)
          || !(await messageAttachmentsMatch(duplicate.id, attachments, attachmentTablesReady))) {
          return { status: 409, body: { error: 'client_id was already used for different message content' } };
        }
        return { status: 200, body: await hydrate(duplicate, attachmentTablesReady), message: null };
      }
      await linkAttachments(info.lastInsertRowid, ch.id, req.user.id, attachments);
      let taskId = null;
      if (kind === 'task') {
        try {
          const task = await createTask(req.user, {
            title: body, department_id: deptId, assignee_id: b.assignee_id, due_at: b.due_at, priority: b.priority,
          }, { relax: true });
          taskId = task.id;
          await db.prepare('UPDATE messages SET task_id=? WHERE id=?').run(taskId, info.lastInsertRowid);
          await db.prepare('UPDATE tasks SET source_message_id=? WHERE id=?').run(info.lastInsertRowid, taskId);
        } catch (error) {
          error.status = error.status || 500;
          throw error;
        }
      }
      const message = await hydrate(await db.prepare(`${selectMsg} WHERE m.id=?`).get(info.lastInsertRowid), attachmentTablesReady);
      return { status: 201, body: message, message };
    })();
    if (result.message) {
      if (ch.department_id) emitDept(ch.department_id, 'message:new', result.message);
      else emitOrg('message:new', result.message);
    }
    return res.status(result.status).json(result.body);
  }

  const msg = await db.transaction(async () => {
    let taskId = null;
    if (kind === 'task') {
      const task = await createTask(req.user, {
        title: body, department_id: deptId, assignee_id: b.assignee_id, due_at: b.due_at, priority: b.priority,
      }, { relax: true });
      taskId = task.id;
    }
    const info = await db.prepare('INSERT INTO messages (channel_id,user_id,kind,body,task_id,reply_to,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(ch.id, req.user.id, kind, body, taskId, b.reply_to || null, now());
    await linkAttachments(info.lastInsertRowid, ch.id, req.user.id, attachments);
    if (taskId) await db.prepare('UPDATE tasks SET source_message_id=? WHERE id=?').run(info.lastInsertRowid, taskId);
    return hydrate(await db.prepare(`${selectMsg} WHERE m.id=?`).get(info.lastInsertRowid), attachmentTablesReady);
  })();
  if (ch.department_id) emitDept(ch.department_id, 'message:new', msg); else emitOrg('message:new', msg);
  res.status(201).json(msg);
}

r.post('/channels/:id/messages', auth, validateKnownClientMessage, idempotent(createMessage));

r.post('/channels/:id/read-cursor', auth, idempotent(async (req, res) => {
  const channel = await db.prepare('SELECT * FROM channels WHERE id=?').get(req.params.id);
  if (!canSeeChannel(req.user, channel)) return res.status(403).json({ error: 'No access' });
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
  const messageId = Number((req.body || {}).last_read_message_id);
  if (!Number.isSafeInteger(messageId) || messageId < 1) {
    return res.status(400).json({ error: 'last_read_message_id must be a positive message id' });
  }
  const message = await db.prepare('SELECT id FROM messages WHERE id=? AND channel_id=?').get(messageId, channel.id);
  if (!message) return res.status(400).json({ error: 'Message does not belong to this channel' });
  const timestamp = now();
  await db.prepare(`INSERT INTO channel_read_cursors (user_id,channel_id,last_read_message_id,updated_at)
    VALUES (?,?,?,?)
    ON CONFLICT (user_id,channel_id) DO UPDATE SET
      last_read_message_id=CASE
        WHEN excluded.last_read_message_id>channel_read_cursors.last_read_message_id
          THEN excluded.last_read_message_id
        ELSE channel_read_cursors.last_read_message_id END,
      updated_at=CASE
        WHEN excluded.last_read_message_id>channel_read_cursors.last_read_message_id
          THEN excluded.updated_at
        ELSE channel_read_cursors.updated_at END`)
    .run(req.user.id, channel.id, message.id, timestamp);
  const cursor = await db.prepare(`SELECT channel_id,last_read_message_id,updated_at
    FROM channel_read_cursors WHERE user_id=? AND channel_id=?`).get(req.user.id, channel.id);
  res.json(cursor);
}));

r.post('/messages/:id/ack', auth, idempotent(async (req, res) => {
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
  const m = await db.prepare('SELECT m.*, c.department_id AS dept FROM messages m JOIN channels c ON c.id=m.channel_id WHERE m.id=?').get(req.params.id);
  if (!m || m.kind !== 'notice') return res.status(404).json({ error: 'Notice not found' });
  if (m.dept && !canAccessDept(req.user, m.dept)) return res.status(403).json({ error: 'No access' });
  await db.prepare('INSERT OR IGNORE INTO notice_acks (message_id,user_id,acked_at) VALUES (?,?,?)').run(m.id, req.user.id, now());
  const n = (await db.prepare('SELECT COUNT(*) n FROM notice_acks WHERE message_id=?').get(m.id)).n;
  const evt = { message_id: m.id, acks: n };
  if (m.dept) emitDept(m.dept, 'notice:ack', evt); else emitOrg('notice:ack', evt);
  res.json(evt);
}));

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
