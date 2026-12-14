'use strict';

const asyncRouter = require('../async-router');
const { db } = require('../db');
const { auth } = require('../auth');
const notifications = require('../notifications');

const r = asyncRouter();
const httpErr = (status, message, code) => Object.assign(new Error(message), { status, code });
const isOwner = (user) => user.role === 'owner';
const canRead = (user) => ['owner', 'auditor'].includes(user.role);

r.get('/notifications/status', auth, async (req, res) => {
  if (!canRead(req.user)) return res.status(403).json({ error: 'Not allowed' });
  res.json(await notifications.getStatus());
});

r.get('/notifications/outbox', auth, async (req, res) => {
  if (!canRead(req.user)) return res.status(403).json({ error: 'Not allowed' });
  const limit = Number(req.query.limit || 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return res.status(400).json({ error: 'limit must be from 1 to 100' });
  const rows = isOwner(req.user)
    ? await db.prepare(`SELECT o.id,o.recipient_id,u.full_name,o.channel,o.template_key,o.language,
        o.template_version,o.status,o.attempts,o.next_attempt_at,o.last_error_code,o.created_at,
        o.updated_at,o.delivered_at
      FROM notification_outbox o JOIN users u ON u.id=o.recipient_id
      ORDER BY o.created_at DESC,o.id DESC LIMIT ?`).all(limit)
    : await db.prepare(`SELECT o.channel,o.template_key,o.language,o.template_version,o.status,
        o.attempts,o.next_attempt_at,o.last_error_code,o.created_at,o.updated_at,o.delivered_at
      FROM notification_outbox o ORDER BY o.created_at DESC,o.id DESC LIMIT ?`).all(limit);
  res.json({ rows });
});

r.get('/notifications/templates', auth, async (req, res) => {
  if (!isOwner(req.user)) return res.status(403).json({ error: 'Only the owner can manage notification templates' });
  const rows = await db.prepare(`SELECT template_key,language,version,title,body,updated_at
    FROM notification_templates WHERE is_current=1 ORDER BY template_key,language`).all();
  res.json(rows);
});

r.put('/notifications/templates/:templateKey/:language', auth, async (req, res) => {
  if (!isOwner(req.user)) return res.status(403).json({ error: 'Only the owner can edit notification templates' });
  const body = req.body || {};
  res.json(await notifications.saveTemplate(
    String(req.params.templateKey), String(req.params.language),
    body.title, body.body, req.user.id,
  ));
});

r.get('/notifications/recipients', auth, async (req, res) => {
  if (!isOwner(req.user)) return res.status(403).json({ error: 'Only the owner can manage notification consent' });
  const rows = await db.prepare(`SELECT u.id,u.full_name,u.phone,u.department_id,d.name AS department_name
    FROM users u JOIN departments d ON d.id=u.department_id
    WHERE u.active=1 AND u.role IN ('head','supervisor','staff','field') AND d.active=1
    ORDER BY u.full_name`).all();
  res.json(rows);
});

r.get('/notifications/consents', auth, async (req, res) => {
  if (!isOwner(req.user)) return res.status(403).json({ error: 'Only the owner can view notification consent details' });
  const rows = await db.prepare(`SELECT c.id,c.user_id,u.full_name,c.channel,c.contact,c.status,
      c.recorded_by,c.consent_at,c.updated_at
    FROM notification_consents c JOIN users u ON u.id=c.user_id
    ORDER BY c.updated_at DESC,c.id DESC`).all();
  res.json(rows);
});

r.put('/notifications/consents/:userId/:channel', auth, async (req, res) => {
  if (!isOwner(req.user)) return res.status(403).json({ error: 'Only the owner can record notification consent' });
  const userId = Number(req.params.userId);
  const body = req.body || {};
  res.json(await notifications.setConsent(
    userId, String(req.params.channel), body.contact, body.opted_in, req.user.id,
  ));
});

r.put('/notifications/settings', auth, async (req, res) => {
  if (!isOwner(req.user)) return res.status(403).json({ error: 'Only the owner can change notification settings' });
  const settings = await notifications.updateSettings((req.body || {}).enabled, req.user.id);
  res.json({ enabled: Boolean(settings.enabled), updated_at: settings.updated_at });
});

r.post('/notifications/test', auth, async (req, res) => {
  if (!isOwner(req.user)) return res.status(403).json({ error: 'Only the owner can send a test notice' });
  const body = req.body || {};
  const queued = await notifications.queueTestNotice({
    recipientId: Number(body.recipient_id),
    channel: String(body.channel || ''),
    language: String(body.language || ''),
    idempotencyKey: String(body.idempotency_key || ''),
    actorId: req.user.id,
  });
  if (queued.duplicate) return res.json({ duplicate: true, outbox: queued.row });
  const result = await notifications.processOutboxItem(queued.row.id);
  res.status(201).json({ duplicate: false, outbox: result });
});

r.post('/notifications/outbox/:id/retry', auth, async (req, res) => {
  if (!isOwner(req.user)) return res.status(403).json({ error: 'Only the owner can retry notification delivery' });
  const id = String(req.params.id || '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'Invalid outbox ID' });
  await notifications.retryOutboxItem(id, req.user.id);
  const result = await notifications.processOutboxItem(id);
  if (!result) throw httpErr(500, 'Notification outbox item disappeared');
  res.json(result);
});

r.use((error, req, res, next) => {
  if (error.status === 503) {
    return res.status(503).json({
      error: error.message || 'Notifications are unavailable',
      ...(error.code ? { code: error.code } : {}),
    });
  }
  return next(error);
});

module.exports = r;
