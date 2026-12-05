const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { db, now, audit } = require('../db');
const { idempotent } = require('../idempotency');
const { auth, canAccessDept } = require('../auth');
const { emitDept, emitOrg } = require('../realtime');

const r = express.Router({ mergeParams: true });
const root = process.env.PRIVATE_MEDIA_DIR || path.join(__dirname, '..', '..', 'uploads', 'private-media');
const allowed = {
  'audio/webm': { ext: 'webm', signatures: ['1a45dfa3'] },
  'audio/mp4': { ext: 'm4a' },
};
const err = (status, message) => Object.assign(new Error(message), { status });

async function getChannel(req, res, write = false) {
  const channel = await db.prepare('SELECT * FROM channels WHERE id=?').get(req.params.id);
  if (!channel) { res.status(404).json({ error: 'Chat board not found' }); return null; }
  if (channel.department_id !== null && !canAccessDept(req.user, channel.department_id)) { res.status(403).json({ error: 'No access' }); return null; }
  if (write && req.user.role === 'auditor') { res.status(403).json({ error: 'Auditors have read-only access' }); return null; }
  return channel;
}

r.post('/', auth, idempotent(async (req, res) => {
  let file;
  try {
    const channel = await getChannel(req, res, true); if (!channel) return;
    const { mime, dataUrl } = req.body || {};
    const type = allowed[mime];
    const match = typeof dataUrl === 'string' && dataUrl.match(/^data:(audio\/(?:webm|mp4))(?:;[^,]*)?;base64,([A-Za-z0-9+/=]+)$/);
    if (!type || !match || match[1] !== mime) throw err(400, 'Record an audio/webm or audio/mp4 voice note');
    const bytes = Buffer.from(match[2], 'base64');
    if (!bytes.length || bytes.length > 2 * 1024 * 1024) throw err(413, 'Voice note must be 2 MB or smaller');
    const sig = bytes.subarray(0, 4).toString('hex');
    if (mime === 'audio/webm' && !type.signatures.includes(sig)) throw err(400, 'Audio content does not match its file type');
    if (mime === 'audio/mp4' && bytes.toString('ascii', 4, 8) !== 'ftyp') throw err(400, 'Audio content does not match its file type');
    const voiceId = crypto.randomUUID();
    await fs.promises.mkdir(root, { recursive: true });
    file = path.join(root, `voice-${voiceId}.${type.ext}`);
    await fs.promises.writeFile(file, bytes, { flag: 'wx', mode: 0o640 });
    const created = now();
    const info = await db.prepare('INSERT INTO messages (channel_id,user_id,kind,body,created_at) VALUES (?,?,?,?,?)')
      .run(channel.id, req.user.id, 'discussion', `voice-note:${voiceId}`, created);
    await audit(req.user.id, 'voice_note', 'message', info.lastInsertRowid, { channel_id: channel.id });
    const message = await db.prepare('SELECT m.*, u.full_name AS user_name, u.role AS user_role FROM messages m JOIN users u ON u.id=m.user_id WHERE m.id=?').get(info.lastInsertRowid);
    if (channel.department_id) emitDept(channel.department_id, 'message:new', message); else emitOrg('message:new', message);
    return res.status(201).json(message);
  } catch (error) {
    if (file) await fs.promises.unlink(file).catch(() => {});
    return res.status(error.status || 500).json({ error: error.status ? error.message : 'Could not save voice note' });
  }
}));

r.get('/:voiceId', auth, async (req, res) => {
  try {
    const channel = await getChannel(req, res); if (!channel) return;
    if (!/^[0-9a-f-]{36}$/i.test(req.params.voiceId)) return res.status(404).json({ error: 'Voice note not found' });
    const message = await db.prepare("SELECT id FROM messages WHERE channel_id=? AND body=? AND kind='discussion'").get(channel.id, `voice-note:${req.params.voiceId}`);
    if (!message) return res.status(404).json({ error: 'Voice note not found' });
    const files = ['webm', 'm4a'].map((ext) => path.join(root, `voice-${req.params.voiceId}.${ext}`));
    let file = null;
    for (const candidate of files) { try { await fs.promises.access(candidate); file = candidate; break; } catch (_) {} }
    if (!file) return res.status(404).json({ error: 'Voice note file is unavailable' });
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    const bytes = await fs.promises.readFile(file);
    res.type(file.endsWith('.m4a') ? 'audio/mp4' : 'audio/webm');
    res.set('Content-Length', String(bytes.length));
    return res.send(bytes);
  } catch (_) { return res.status(500).json({ error: 'Could not load voice note' }); }
});

module.exports = r;
