const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { db, now, audit } = require('../db');
const { idempotent } = require('../idempotency');
const { auth, canAccessDept } = require('../auth');
const { emitDept, emitOrg } = require('../realtime');
const mediaStorage = require('../private-media-storage');
const voiceStorage = require('../voice-note-storage');

const r = express.Router({ mergeParams: true });
const root = mediaStorage.root;
const STORAGE_UNAVAILABLE = 'voice_notes_unavailable';
const allowed = {
  'audio/webm': { ext: 'webm', signatures: ['1a45dfa3'] },
  'audio/mp4': { ext: 'm4a' },
};
const CLIENT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const err = (status, message) => Object.assign(new Error(message), { status });

async function getChannel(req, res, write = false) {
  const channel = await db.prepare('SELECT * FROM channels WHERE id=?').get(req.params.id);
  if (!channel) { res.status(404).json({ error: 'Chat board not found' }); return null; }
  if (channel.department_id !== null && !canAccessDept(req.user, channel.department_id)) { res.status(403).json({ error: 'No access' }); return null; }
  if (write && req.user.role === 'auditor') { res.status(403).json({ error: 'Auditors have read-only access' }); return null; }
  return channel;
}

async function requireMediaStorage(req, res, next) {
  try {
    const channel = await getChannel(req, res, true);
    if (!channel) return;
    req.voiceChannel = channel;
    const storageStatus = await voiceStorage.inspectAvailability();
    if (!storageStatus.available) {
      return res.status(503).json({
        error: storageStatus.detail === 'storage_not_configured' || storageStatus.detail === 'bucket_not_configured'
          ? 'Private voice note storage is not configured.'
          : 'Voice note storage is unavailable.',
        code: STORAGE_UNAVAILABLE,
        reason: storageStatus.reason,
        detail: storageStatus.detail || null,
      });
    }
    return next();
  } catch (error) {
    return next(error);
  }
}

function parseUpload(body) {
  const { mime, dataUrl, client_id: clientId, client_created_at: clientCreatedAt } = body || {};
  const type = allowed[mime];
  const match = typeof dataUrl === 'string' && dataUrl.match(/^data:(audio\/(?:webm|mp4))(?:;[^,]*)?;base64,([A-Za-z0-9+/=]+)$/);
  if (!type || !match || match[1] !== mime) throw err(400, 'Record an audio/webm or audio/mp4 voice note');
  if (clientId !== undefined && clientId !== null && clientId !== '' && (typeof clientId !== 'string' || !CLIENT_ID_RE.test(clientId))) {
    throw err(400, 'client_id must be a UUID');
  }
  let timestamp = null;
  if (clientCreatedAt !== undefined && clientCreatedAt !== null && clientCreatedAt !== '') {
    const time = Date.parse(clientCreatedAt);
    if (!Number.isFinite(time)) throw err(400, 'client_created_at must be a valid timestamp');
    timestamp = new Date(time).toISOString();
  }
  const bytes = Buffer.from(match[2], 'base64');
  if (!bytes.length || bytes.length > 2 * 1024 * 1024) throw err(413, 'Voice note must be 2 MB or smaller');
  const sig = bytes.subarray(0, 4).toString('hex');
  if (mime === 'audio/webm' && !type.signatures.includes(sig)) throw err(400, 'Audio content does not match its file type');
  if (mime === 'audio/mp4' && bytes.toString('ascii', 4, 8) !== 'ftyp') throw err(400, 'Audio content does not match its file type');
  return { mime, type, bytes, clientId: clientId || null, clientCreatedAt: timestamp };
}

async function findVoiceFile(voiceId) {
  for (const ext of ['webm', 'm4a']) {
    const candidate = path.join(root, `voice-${voiceId}.${ext}`);
    try { await fs.promises.access(candidate); return candidate; } catch (_) {}
  }
  return null;
}

async function sameVoiceContent(message, bytes) {
  const match = /^voice-note:([0-9a-f-]{36})$/i.exec(message.body || '');
  if (!match) return false;
  if (message.voice_storage_key) return (await voiceStorage.get(message.voice_storage_key)).equals(bytes);
  const file = await findVoiceFile(match[1]);
  if (!file) throw err(500, 'Existing voice note file is unavailable');
  return (await fs.promises.readFile(file)).equals(bytes);
}

async function validateVoiceReplay(req, res, next) {
  const body = req.body || {};
  if (!body.client_id) return next();
  try {
    const upload = parseUpload(body);
    req.voiceUpload = upload;
    const channel = req.voiceChannel || await getChannel(req, res, true);
    if (!channel) return;
    const existing = await db.prepare("SELECT * FROM messages WHERE channel_id=? AND user_id=? AND client_id=? AND kind='discussion'")
      .get(channel.id, req.user.id, upload.clientId);
    if (!existing) return next();
    if (!(await sameVoiceContent(existing, upload.bytes))) {
      return res.status(409).json({ error: 'client_id was already used for different voice-note content' });
    }
    if (req.get('Idempotency-Key')) return next();
    const message = await db.prepare('SELECT m.*, u.full_name AS user_name, u.role AS user_role FROM messages m JOIN users u ON u.id=m.user_id WHERE m.id=?').get(existing.id);
    delete message.voice_storage_key;
    return res.status(200).json(message);
  } catch (error) {
    return res.status(error.status || 500).json({ error: error.status ? error.message : 'Could not validate voice note replay' });
  }
}

r.post('/', auth, requireMediaStorage, validateVoiceReplay, idempotent(async (req, res) => {
  let storageKey;
  let writingMedia = false;
  try {
    const channel = req.voiceChannel || await getChannel(req, res, true); if (!channel) return;
    const upload = req.voiceUpload || parseUpload(req.body);
    const { mime, type, bytes, clientId, clientCreatedAt } = upload;
    if (clientId) {
      const existing = await db.prepare("SELECT * FROM messages WHERE channel_id=? AND user_id=? AND client_id=? AND kind='discussion'")
        .get(channel.id, req.user.id, clientId);
      if (existing) {
        if (!(await sameVoiceContent(existing, bytes))) throw err(409, 'client_id was already used for different voice-note content');
        const message = await db.prepare('SELECT m.*, u.full_name AS user_name, u.role AS user_role FROM messages m JOIN users u ON u.id=m.user_id WHERE m.id=?').get(existing.id);
        return res.status(200).json(message);
      }
    }
    const voiceId = crypto.randomUUID();
    writingMedia = true;
    storageKey = voiceStorage.createKey(voiceId, type.ext);
    await voiceStorage.put(storageKey, bytes, mime);
    writingMedia = false;
    const created = now();
    const info = clientId
      ? await db.prepare(`INSERT INTO messages
          (channel_id,user_id,kind,body,voice_storage_key,created_at,client_id,client_created_at)
          VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
        .run(channel.id, req.user.id, 'discussion', `voice-note:${voiceId}`, storageKey, created, clientId, clientCreatedAt)
      : await db.prepare('INSERT INTO messages (channel_id,user_id,kind,body,voice_storage_key,created_at) VALUES (?,?,?,?,?,?)')
        .run(channel.id, req.user.id, 'discussion', `voice-note:${voiceId}`, storageKey, created);
    if (!info.changes) {
      await voiceStorage.remove(storageKey);
      storageKey = null;
      const existing = await db.prepare("SELECT * FROM messages WHERE channel_id=? AND user_id=? AND client_id=? AND kind='discussion'")
        .get(channel.id, req.user.id, clientId);
      if (!existing || !(await sameVoiceContent(existing, bytes))) {
        throw err(409, 'client_id was already used for different voice-note content');
      }
      const message = await db.prepare('SELECT m.*, u.full_name AS user_name, u.role AS user_role FROM messages m JOIN users u ON u.id=m.user_id WHERE m.id=?').get(existing.id);
      delete message.voice_storage_key;
      return res.status(200).json(message);
    }
    await audit(req.user.id, 'voice_note', 'message', info.lastInsertRowid, { channel_id: channel.id });
    const message = await db.prepare('SELECT m.*, u.full_name AS user_name, u.role AS user_role FROM messages m JOIN users u ON u.id=m.user_id WHERE m.id=?').get(info.lastInsertRowid);
    delete message.voice_storage_key;
    if (channel.department_id) emitDept(channel.department_id, 'message:new', message); else emitOrg('message:new', message);
    return res.status(201).json(message);
  } catch (error) {
    if (storageKey) {
      try { await voiceStorage.remove(storageKey); }
      catch (cleanupError) {
        console.error('Could not remove an uncommitted voice note.', { code: cleanupError.code || 'UNKNOWN' });
      }
    }
    if (writingMedia) {
      const storageStatus = await voiceStorage.inspectAvailability();
      return res.status(503).json({
        error: storageStatus.detail === 'storage_not_configured' || storageStatus.detail === 'bucket_not_configured'
          ? 'Private voice note storage is not configured.'
          : 'Voice note storage is unavailable.',
        code: STORAGE_UNAVAILABLE,
        reason: storageStatus.reason || 'storage_unavailable',
        detail: storageStatus.detail || null,
      });
    }
    return res.status(error.status || 500).json({ error: error.status ? error.message : 'Could not save voice note' });
  }
}));

r.get('/:voiceId', auth, async (req, res) => {
  try {
    const channel = await getChannel(req, res); if (!channel) return;
    if (!/^[0-9a-f-]{36}$/i.test(req.params.voiceId)) return res.status(404).json({ error: 'Voice note not found' });
    const message = await db.prepare("SELECT id FROM messages WHERE channel_id=? AND body=? AND kind='discussion'").get(channel.id, `voice-note:${req.params.voiceId}`);
    if (!message) return res.status(404).json({ error: 'Voice note not found' });
    const voice = await db.prepare("SELECT voice_storage_key FROM messages WHERE channel_id=? AND body=? AND kind='discussion'")
      .get(channel.id, `voice-note:${req.params.voiceId}`);
    if (!voice) return res.status(404).json({ error: 'Voice note not found' });
    let bytes;
    let mime;
    if (voice.voice_storage_key) {
      bytes = await voiceStorage.get(voice.voice_storage_key);
      mime = voice.voice_storage_key.endsWith('.m4a') ? 'audio/mp4' : 'audio/webm';
    } else {
      const files = ['webm', 'm4a'].map((ext) => path.join(root, `voice-${req.params.voiceId}.${ext}`));
      let file = null;
      for (const candidate of files) {
        try { await fs.promises.access(candidate); file = candidate; break; }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      if (!file) return res.status(404).json({ error: 'Voice note file is unavailable' });
      bytes = await fs.promises.readFile(file);
      mime = file.endsWith('.m4a') ? 'audio/mp4' : 'audio/webm';
    }
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.type(mime);
    res.set('Content-Length', String(bytes.length));
    return res.send(bytes);
  } catch (error) {
    if (error.status === 404) return res.status(404).json({ error: 'Voice note file is unavailable' });
    if (error.status === 502 || error.status === 503) {
      return res.status(503).json({ error: 'Voice note storage is unavailable', code: STORAGE_UNAVAILABLE });
    }
    return res.status(500).json({ error: 'Could not load voice note' });
  }
});

module.exports = r;
