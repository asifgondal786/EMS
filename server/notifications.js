'use strict';

const crypto = require('node:crypto');
const { db, now, audit } = require('./db');
const { getAdapter } = require('./notification-adapter');

const CHANNELS = new Set(['sms', 'whatsapp']);
const LANGUAGES = new Set(['en', 'ur']);
const RETRY_DELAY_MINUTES = [1, 5, 15, 60, 360];
const MAX_HOURLY_PER_CONTACT = 1;
const MAX_DAILY_TOTAL = 20;
const httpErr = (status, message, code) => Object.assign(new Error(message), { status, code });

function normalizeContact(value) {
  const contact = String(value || '').trim().replace(/[\s().-]/g, '');
  if (!/^\+[1-9]\d{7,14}$/.test(contact)) throw httpErr(400, 'Contact must be a valid international phone number');
  return contact;
}

function sanitizeVariable(value) {
  return String(value || '')
    .normalize('NFC')
    .replace(/[^\p{L}\p{N} .'-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40);
}

function renderTemplate(template, fullName) {
  const firstName = sanitizeVariable(String(fullName || '').split(/\s+/)[0]);
  return {
    title: template.title.replaceAll('{{first_name}}', firstName),
    text: template.body.replaceAll('{{first_name}}', firstName),
  };
}

function validateTemplate(title, body) {
  const normalizedTitle = String(title || '').trim();
  const normalizedBody = String(body || '').trim();
  if (!normalizedTitle || normalizedTitle.length > 100 || !normalizedBody || normalizedBody.length > 500) {
    throw httpErr(400, 'Template title and message must be within their length limits');
  }
  for (const value of [normalizedTitle, normalizedBody]) {
    const variables = [...value.matchAll(/{{\s*([^{}]+?)\s*}}/g)].map((match) => match[1]);
    if (variables.some((variable) => variable !== 'first_name')) {
      throw httpErr(400, 'Only the first_name template variable is supported');
    }
    if (value.replace(/{{\s*first_name\s*}}/g, '').includes('{{')
      || value.replace(/{{\s*first_name\s*}}/g, '').includes('}}')) {
      throw httpErr(400, 'Template contains an invalid variable');
    }
  }
  return { title: normalizedTitle, body: normalizedBody };
}

function getRuntimeAdapter(adapterOverride) {
  return adapterOverride || getAdapter();
}

async function getSettings() {
  return db.prepare('SELECT id,enabled,updated_by,updated_at FROM notification_settings WHERE id=1').get();
}

async function requireSendingEnabled(adapterOverride) {
  const adapter = getRuntimeAdapter(adapterOverride);
  if (!adapter) throw httpErr(503, 'Mock notifications are unavailable on this host', 'notification_adapter_unavailable');
  const settings = await getSettings();
  if (!settings || !settings.enabled) throw httpErr(503, 'Notifications are disabled', 'notifications_disabled');
  return adapter;
}

async function getStatus() {
  const settings = await getSettings();
  const adapter = getAdapter();
  const providerStatus = adapter ? await adapter.status() : { available: false, adapter: 'off' };
  const counts = await db.prepare(`SELECT status,COUNT(*) AS count FROM notification_outbox
    GROUP BY status`).all();
  return {
    enabled: Boolean(settings && settings.enabled && providerStatus.available),
    settings_enabled: Boolean(settings && settings.enabled),
    configured: Boolean(providerStatus.available),
    adapter: providerStatus.adapter,
    counts: Object.fromEntries(counts.map((row) => [row.status, Number(row.count)])),
  };
}

async function updateSettings(enabled, actorId) {
  if (typeof enabled !== 'boolean') throw httpErr(400, 'enabled must be true or false');
  if (enabled && !getAdapter()) {
    throw httpErr(503, 'Mock notifications require the local/test-only mock adapter', 'notification_adapter_unavailable');
  }
  const updatedAt = now();
  await db.transaction(async () => {
    await db.prepare('UPDATE notification_settings SET enabled=?,updated_by=?,updated_at=? WHERE id=1')
      .run(Number(enabled), actorId, updatedAt);
    await audit(actorId, 'notification_settings_update', 'notification_settings', 1, { enabled });
  })();
  return getSettings();
}

async function saveTemplate(templateKey, language, title, body, actorId) {
  if (templateKey !== 'test_notice' || !LANGUAGES.has(language)) {
    throw httpErr(400, 'Only the bilingual test_notice template is supported');
  }
  const template = validateTemplate(title, body);
  const updatedAt = now();
  const saved = await db.transaction(async () => {
    const current = await db.prepare(`SELECT version FROM notification_templates
      WHERE template_key=? AND language=? AND is_current=1`).get(templateKey, language);
    const version = Number(current && current.version || 0) + 1;
    await db.prepare(`UPDATE notification_templates SET is_current=0
      WHERE template_key=? AND language=? AND is_current=1`).run(templateKey, language);
    await db.prepare(`INSERT INTO notification_templates
      (template_key,language,version,title,body,is_current,updated_by,updated_at)
      VALUES (?,?,?,?,?,1,?,?)`).run(templateKey, language, version, template.title, template.body, actorId, updatedAt);
    await audit(actorId, 'notification_template_update', 'notification_template', null, {
      template_id: templateKey, language, version,
    });
    return { template_key: templateKey, language, version, title: template.title, body: template.body, updated_at: updatedAt };
  })();
  return saved;
}

async function setConsent(userId, channel, contactValue, optedIn, actorId) {
  if (!Number.isSafeInteger(userId) || userId < 1 || !CHANNELS.has(channel) || typeof optedIn !== 'boolean') {
    throw httpErr(400, 'A valid employee, channel and consent status are required');
  }
  const contact = normalizeContact(contactValue);
  const target = await db.prepare(`SELECT id FROM users WHERE id=? AND active=1
    AND role IN ('head','supervisor','staff','field')
    AND EXISTS (SELECT 1 FROM departments d WHERE d.id=users.department_id AND d.active=1)`).get(userId);
  if (!target) throw httpErr(404, 'Active employee not found');
  const changedAt = now();
  const status = optedIn ? 'opted_in' : 'opted_out';
  return db.transaction(async () => {
    await db.prepare(`INSERT INTO notification_consents
      (user_id,channel,contact,status,recorded_by,consent_at,updated_at)
      VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(user_id,channel,contact) DO UPDATE SET
        status=excluded.status,recorded_by=excluded.recorded_by,
        consent_at=excluded.consent_at,updated_at=excluded.updated_at`)
      .run(userId, channel, contact, status, actorId, changedAt, changedAt);
    const consent = await db.prepare(`SELECT id,user_id,channel,contact,status,recorded_by,consent_at,updated_at
      FROM notification_consents WHERE user_id=? AND channel=? AND contact=?`).get(userId, channel, contact);
    await audit(actorId, 'notification_consent_update', 'notification_consent', consent.id, {
      recipient_id: userId, channel, status, consent_at: changedAt,
    });
    return consent;
  })();
}

function incrementRateLimit(windowKey, updatedAt, maximum) {
  return db.prepare(`INSERT INTO notification_rate_limits (window_key,count,updated_at)
    VALUES (?,1,?)
    ON CONFLICT(window_key) DO UPDATE SET
      count=notification_rate_limits.count+1,updated_at=excluded.updated_at
    WHERE notification_rate_limits.count < ?`).run(windowKey, updatedAt, maximum);
}

async function queueTestNotice({ recipientId, channel, language, idempotencyKey, actorId }) {
  await requireSendingEnabled();
  if (!Number.isSafeInteger(recipientId) || recipientId < 1
    || !CHANNELS.has(channel) || !LANGUAGES.has(language)
    || !/^[A-Za-z0-9._:-]{16,120}$/.test(String(idempotencyKey || ''))) {
    throw httpErr(400, 'A valid recipient, channel, language and idempotency key are required');
  }
  const at = now();
  const hourlyKey = `contact:${recipientId}:${channel}:${at.slice(0, 13)}`;
  const dailyKey = `global:${at.slice(0, 10)}`;
  return db.transaction(async () => {
    const existing = await db.prepare('SELECT * FROM notification_outbox WHERE idempotency_key=?').get(idempotencyKey);
    if (existing) return { row: existing, duplicate: true };

    const recipient = await db.prepare(`SELECT id,full_name,phone FROM users
      WHERE id=? AND active=1 AND role IN ('head','supervisor','staff','field')
        AND EXISTS (SELECT 1 FROM departments d WHERE d.id=users.department_id AND d.active=1)`).get(recipientId);
    if (!recipient) throw httpErr(404, 'Active employee not found');
    const contact = normalizeContact(recipient.phone);
    const consent = await db.prepare(`SELECT id FROM notification_consents
      WHERE user_id=? AND channel=? AND contact=? AND status='opted_in'`)
      .get(recipientId, channel, contact);
    if (!consent) throw httpErr(409, 'Current contact has no active consent', 'notification_consent_required');
    const template = await db.prepare(`SELECT version FROM notification_templates
      WHERE template_key='test_notice' AND language=? AND is_current=1`).get(language);
    if (!template) throw httpErr(503, 'Test notice template is unavailable');

    await db.prepare('DELETE FROM notification_rate_limits WHERE updated_at < ?')
      .run(new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString());
    const hourly = await incrementRateLimit(hourlyKey, at, MAX_HOURLY_PER_CONTACT);
    if (!hourly.changes) throw httpErr(429, 'Only one test notice per contact and channel is allowed each hour', 'notification_rate_limited');
    const daily = await incrementRateLimit(dailyKey, at, MAX_DAILY_TOTAL);
    if (!daily.changes) throw httpErr(429, 'The daily mock notice limit has been reached', 'notification_rate_limited');

    const id = crypto.randomUUID();
    await db.prepare(`INSERT INTO notification_outbox
      (id,idempotency_key,recipient_id,channel,consent_id,template_key,language,template_version,
       status,attempts,next_attempt_at,last_error_code,created_by,created_at,updated_at)
      VALUES (?,?,?,?,?,'test_notice',?,?, 'queued',0,?,NULL,?,?,?)`)
      .run(id, idempotencyKey, recipientId, channel, consent.id, language, template.version, at, actorId, at, at);
    await audit(actorId, 'notification_outbox_queued', 'notification_outbox', null, {
      outbox_id: id, recipient_id: recipientId, channel, template_id: 'test_notice',
      template_version: Number(template.version), status: 'queued',
    });
    return { row: await db.prepare('SELECT * FROM notification_outbox WHERE id=?').get(id), duplicate: false };
  })();
}

async function recordStatus(row, status, errorCode, deliveredAt, actorId = null) {
  const updatedAt = now();
  await db.transaction(async () => {
    await db.prepare(`UPDATE notification_outbox SET status=?,last_error_code=?,next_attempt_at=?,
      delivered_at=?,updated_at=? WHERE id=?`)
      .run(status, errorCode, status === 'retry' ? deliveredAt : null, status === 'delivered' ? deliveredAt : null, updatedAt, row.id);
    await audit(actorId, 'notification_delivery_status', 'notification_outbox', null, {
      outbox_id: row.id, recipient_id: row.recipient_id, channel: row.channel,
      template_id: row.template_key, status, attempt: Number(row.attempts),
      ...(errorCode ? { error_code: errorCode } : {}),
    });
  })();
  return db.prepare('SELECT * FROM notification_outbox WHERE id=?').get(row.id);
}

async function processOutboxItem(id, adapterOverride = null, clock = () => new Date()) {
  const adapter = await requireSendingEnabled(adapterOverride);
  const at = clock().toISOString();
  const claimed = await db.transaction(async () => {
    const changed = await db.prepare(`UPDATE notification_outbox
      SET status='processing',attempts=attempts+1,updated_at=?
      WHERE id=? AND status IN ('queued','retry')
        AND (next_attempt_at IS NULL OR next_attempt_at<=?)`).run(at, id, at);
    if (changed.changes !== 1) return null;
    return db.prepare('SELECT * FROM notification_outbox WHERE id=?').get(id);
  })();
  if (!claimed) return db.prepare('SELECT * FROM notification_outbox WHERE id=?').get(id);

  const recipient = await db.prepare(`SELECT id,full_name,phone,active,role,
      EXISTS (SELECT 1 FROM departments d WHERE d.id=users.department_id AND d.active=1) AS department_active
    FROM users WHERE id=?`).get(claimed.recipient_id);
  let contact = '';
  try { contact = normalizeContact(recipient && recipient.phone); } catch { contact = ''; }
  const consent = contact ? await db.prepare(`SELECT id FROM notification_consents
    WHERE id=? AND user_id=? AND channel=? AND contact=? AND status='opted_in'`)
    .get(claimed.consent_id, claimed.recipient_id, claimed.channel, contact) : null;
  if (!recipient || !recipient.active || !recipient.department_active
    || !['head', 'supervisor', 'staff', 'field'].includes(recipient.role) || !consent) {
    return recordStatus(claimed, 'dead', 'consent_inactive', null);
  }
  const template = await db.prepare(`SELECT title,body FROM notification_templates
    WHERE template_key=? AND language=? AND version=?`)
    .get(claimed.template_key, claimed.language, claimed.template_version);
  if (!template) return recordStatus(claimed, 'dead', 'template_unavailable', null);

  try {
    const rendered = renderTemplate(template, recipient.full_name);
    const result = await adapter.send({
      channel: claimed.channel,
      destination: contact,
      title: rendered.title,
      text: rendered.text,
      template_id: claimed.template_key,
      language: claimed.language,
      idempotency_key: claimed.idempotency_key,
    });
    if (!result || result.accepted !== true) throw Object.assign(new Error('Adapter rejected the notice'), { code: 'adapter_rejected' });
    return recordStatus(claimed, 'delivered', null, clock().toISOString());
  } catch (error) {
    const safeCode = /^[a-z0-9_]{1,60}$/i.test(String(error.code || '')) ? String(error.code) : 'delivery_failed';
    const attempt = Number(claimed.attempts);
    if (error.retryable === false || attempt >= RETRY_DELAY_MINUTES.length) {
      return recordStatus(claimed, 'dead', safeCode, null);
    }
    const nextAttempt = new Date(clock().getTime() + RETRY_DELAY_MINUTES[attempt - 1] * 60_000).toISOString();
    return recordStatus(claimed, 'retry', safeCode, nextAttempt);
  }
}

async function processDue(limit = 20, adapterOverride = null, clock = () => new Date()) {
  await requireSendingEnabled(adapterOverride);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Notification worker limit must be from 1 to 100');
  const at = clock().toISOString();
  const interruptedBefore = new Date(clock().getTime() - 10 * 60_000).toISOString();
  const interrupted = await db.prepare(`SELECT * FROM notification_outbox
    WHERE status='processing' AND updated_at<=? ORDER BY updated_at LIMIT ?`).all(interruptedBefore, limit);
  for (const row of interrupted) await recordStatus(row, 'retry', 'worker_interrupted', at);
  const due = await db.prepare(`SELECT id FROM notification_outbox
    WHERE status IN ('queued','retry') AND (next_attempt_at IS NULL OR next_attempt_at<=?)
    ORDER BY created_at,id LIMIT ?`).all(at, limit);
  const results = [];
  for (const row of due) results.push(await processOutboxItem(row.id, adapterOverride, clock));
  return results;
}

async function retryOutboxItem(id, actorId) {
  await requireSendingEnabled();
  return db.transaction(async () => {
    const row = await db.prepare('SELECT * FROM notification_outbox WHERE id=?').get(id);
    if (!row) throw httpErr(404, 'Outbox item not found');
    if (!['retry', 'dead'].includes(row.status)) {
      throw httpErr(409, 'Only retry or dead-letter items can be retried', 'notification_retry_not_allowed');
    }
    const updatedAt = now();
    await db.prepare(`UPDATE notification_outbox SET status='queued',attempts=0,next_attempt_at=?,
      last_error_code=NULL,updated_at=? WHERE id=?`).run(updatedAt, updatedAt, id);
    await audit(actorId, 'notification_outbox_manual_retry', 'notification_outbox', null, {
      outbox_id: id, recipient_id: row.recipient_id, channel: row.channel, prior_status: row.status,
    });
    return db.prepare('SELECT * FROM notification_outbox WHERE id=?').get(id);
  })();
}

module.exports = {
  CHANNELS, LANGUAGES, RETRY_DELAY_MINUTES, normalizeContact, sanitizeVariable,
  renderTemplate, validateTemplate, getSettings, getStatus, updateSettings, saveTemplate,
  setConsent, queueTestNotice, processOutboxItem, processDue, retryOutboxItem,
};
