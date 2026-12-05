const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { db, now, audit } = require('../db');
const { auth, canAccessDept, canManageDept } = require('../auth');
const { emitDept } = require('../realtime');

const r = express.Router({ mergeParams: true });
const root = process.env.PRIVATE_MEDIA_DIR || path.join(__dirname, '..', '..', 'uploads', 'private-media');
const TYPES = {
  'image/jpeg': { ext: 'jpg', starts: [0xff, 0xd8, 0xff] },
  'image/png': { ext: 'png', starts: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  'image/webp': { ext: 'webp', starts: [0x52, 0x49, 0x46, 0x46] },
};
const err = (status, message) => Object.assign(new Error(message), { status });

async function taskFor(req, res) {
  const task = await db.prepare('SELECT id, department_id, assignee_id FROM tasks WHERE id=?').get(req.params.id);
  if (!task) { res.status(404).json({ error: 'Task not found' }); return null; }
  if (!canAccessDept(req.user, task.department_id)) { res.status(403).json({ error: 'No access' }); return null; }
  if (req.user.role === 'auditor' || (req.user.id !== task.assignee_id && !canManageDept(req.user, task.department_id))) {
    res.status(403).json({ error: 'Only the assignee or a supervisor can access task proof' }); return null;
  }
  return task;
}

r.post('/', auth, async (req, res) => {
  try {
    const task = await taskFor(req, res); if (!task) return;
    const { mime, dataUrl } = req.body || {};
    const type = TYPES[mime];
    const match = typeof dataUrl === 'string' && dataUrl.match(/^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/);
    if (!type || !match || match[1] !== mime) throw err(400, 'Upload a JPEG, PNG, or WebP image');
    const bytes = Buffer.from(match[2], 'base64');
    if (!bytes.length || bytes.length > 2 * 1024 * 1024) throw err(413, 'Photo must be 2 MB or smaller');
    if (!type.starts.every((byte, i) => bytes[i] === byte) || (mime === 'image/webp' && bytes.toString('ascii', 8, 12) !== 'WEBP')) throw err(400, 'Image content does not match its file type');
    const proofId = crypto.randomUUID();
    await fs.promises.mkdir(root, { recursive: true });
    const file = path.join(root, `${proofId}.${type.ext}`);
    await fs.promises.writeFile(file, bytes, { flag: 'wx', mode: 0o640 });
    try {
      const created = now();
      await db.prepare('INSERT INTO task_events (task_id,user_id,type,from_status,to_status,progress,note,created_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(task.id, req.user.id, 'photo_proof', null, null, null, `photo-proof:${proofId}`, created);
      await audit(req.user.id, 'photo_proof', 'task', task.id, { proof_id: proofId });
    } catch (error) { await fs.promises.unlink(file).catch(() => {}); throw error; }
    emitDept(task.department_id, 'task:update', { id: task.id });
    res.status(201).json({ id: proofId, mime, created_at: now() });
  } catch (error) { res.status(error.status || 500).json({ error: error.status ? error.message : 'Could not save proof image' }); }
});

r.get('/:proofId', auth, async (req, res) => {
  try {
    const task = await taskFor(req, res); if (!task) return;
    if (!/^[0-9a-f-]{36}$/i.test(req.params.proofId)) return res.status(404).json({ error: 'Photo not found' });
    const event = await db.prepare("SELECT id FROM task_events WHERE task_id=? AND type='photo_proof' AND note=?").get(task.id, `photo-proof:${req.params.proofId}`);
    if (!event) return res.status(404).json({ error: 'Photo not found' });
    const candidates = ['jpg', 'png', 'webp'].map((ext) => path.join(root, `${req.params.proofId}.${ext}`));
    let file = null;
    for (const candidate of candidates) { try { await fs.promises.access(candidate); file = candidate; break; } catch (_) {} }
    if (!file) return res.status(404).json({ error: 'Photo file is unavailable' });
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    return res.sendFile(file);
  } catch (_) { return res.status(500).json({ error: 'Could not load proof image' }); }
});

module.exports = r;
