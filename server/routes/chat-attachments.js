'use strict';

const Busboy = require('busboy');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Transform } = require('node:stream');
const { rateLimit } = require('express-rate-limit');
const asyncRouter = require('../async-router');
const { db, now, audit } = require('../db');
const { auth, canAccessDept, canManageDept } = require('../auth');
const scanner = require('../chat-attachment-scanner');
const storage = require('../chat-attachment-storage');
const voiceStorage = require('../voice-note-storage');
const { tablesReady } = require('../chat-attachment-readiness');

const r = asyncRouter();
const MiB = 1024 * 1024;
const IMAGE_LIMIT = 5 * MiB;
const PDF_LIMIT = 10 * MiB;
const PDF_ENABLED = process.env.CHAT_ATTACHMENT_PDF_ENABLED === 'true';
const MAX_UPLOAD = PDF_ENABLED ? PDF_LIMIT : IMAGE_LIMIT;
const USER_QUOTA = Number(process.env.CHAT_ATTACHMENT_USER_QUOTA_BYTES || 100 * MiB);
const MIN_FREE_PERCENT = Number(process.env.CHAT_ATTACHMENT_MIN_FREE_PERCENT || 15);
const maxRequestBytes = MAX_UPLOAD + 64 * 1024;
const MIME_TYPES = new Map([
  ['image/jpeg', { kind: 'image', extensions: ['.jpg', '.jpeg'], suffix: (bytes) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff }],
  ['image/png', { kind: 'image', extensions: ['.png'], suffix: (bytes) => bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) }],
  ['image/webp', { kind: 'image', extensions: ['.webp'], suffix: (bytes) => bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' }],
  ['application/pdf', { kind: 'pdf', extensions: ['.pdf'], suffix: (bytes) => bytes.toString('ascii', 0, 5) === '%PDF-' }],
]);
const ROLE_RANK = { staff: 1, field: 1, supervisor: 2, head: 3, owner: 4 };
const NOT_READY = 'Chat attachments are not ready yet.';
const httpError = (status, message) => Object.assign(new Error(message), { status });
const quotaError = () => httpError(413, 'Your chat attachment quota is full.');

if (!Number.isSafeInteger(USER_QUOTA) || USER_QUOTA < 1) throw new Error('CHAT_ATTACHMENT_USER_QUOTA_BYTES must be a positive safe integer.');
if (!Number.isInteger(MIN_FREE_PERCENT) || MIN_FREE_PERCENT < 0 || MIN_FREE_PERCENT > 99) {
  throw new Error('CHAT_ATTACHMENT_MIN_FREE_PERCENT must be an integer from 0 to 99.');
}

const uploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ error: 'Too many chat attachment uploads. Try again later.' }),
});

function safeOriginalName(filename) {
  const basename = String(filename || '').replace(/\\/g, '/').split('/').pop() || 'attachment';
  return basename.replace(/[\u0000-\u001f\u007f]/g, '').replace(/[<>:"|?*]/g, '_').trim().slice(0, 120) || 'attachment';
}

function detectType(signature) {
  for (const [mime, definition] of MIME_TYPES) {
    if (definition.suffix(signature)) return { mime, ...definition };
  }
  return null;
}

function getChannel(user, channel) {
  return channel && (channel.department_id === null || canAccessDept(user, channel.department_id));
}

async function checkDiskFloor(additionalBytes = 0) {
  let capacity;
  try {
    capacity = await storage.freeSpace();
  } catch {
    throw httpError(503, 'Upload storage free space cannot be checked; uploads are temporarily disabled.');
  }
  const floor = Math.ceil(capacity.totalBytes * MIN_FREE_PERCENT / 100);
  if (capacity.availableBytes - additionalBytes < floor) {
    throw httpError(507, 'Chat attachment storage is low; uploads are temporarily disabled.');
  }
}

async function currentQuota(userId) {
  const row = await db.prepare('SELECT bytes_used FROM chat_attachment_quotas WHERE user_id=?').get(userId);
  return Number(row ? row.bytes_used : 0);
}

async function requireAttachmentTables(res) {
  if (await tablesReady(db)) return true;
  res.status(503).json({ error: NOT_READY });
  return false;
}

async function receiveUpload(req, id) {
  const contentLength = Number(req.get('Content-Length') || 0);
  if (contentLength && (!Number.isSafeInteger(contentLength) || contentLength > maxRequestBytes)) {
    throw httpError(413, `Attachment must be ${PDF_ENABLED ? '10 MB' : '5 MB'} or smaller.`);
  }
  const temporary = storage.createTemporaryFile(id);
  let upload;
  let parseError;
  let writePromise;

  try {
    await new Promise((resolve, reject) => {
    let parser;
    try {
      parser = Busboy({
        headers: req.headers,
        limits: { files: 2, fields: 2, parts: 3, fileSize: MAX_UPLOAD + 1, fileNameSize: 256 },
      });
    } catch {
      reject(httpError(400, 'Upload must use multipart form data.'));
      return;
    }

    parser.on('file', (field, file, info) => {
      if (field !== 'file' || upload) {
        parseError = httpError(400, 'Upload exactly one file in the file field.');
        file.resume();
        return;
      }

      const signatureParts = [];
      let signatureLength = 0;
      let size = 0;
      const uploadExtension = path.extname(safeOriginalName(info.filename)).toLowerCase();
      const fileLimit = PDF_ENABLED && info.mimeType === 'application/pdf' && uploadExtension === '.pdf'
        ? PDF_LIMIT : IMAGE_LIMIT;
      const hash = crypto.createHash('sha256');
      upload = { filename: safeOriginalName(info.filename), declaredMime: String(info.mimeType || '').toLowerCase() };
      file.once('limit', () => { parseError = httpError(413, `Attachment must be ${fileLimit / MiB} MB or smaller.`); });
      const inspect = new Transform({
        transform(chunk, _encoding, callback) {
          size += chunk.length;
          if (size > fileLimit) {
            parseError = httpError(413, `Attachment must be ${fileLimit / MiB} MB or smaller.`);
            callback();
            return;
          }
          hash.update(chunk);
          if (signatureLength < 12) {
            const part = chunk.subarray(0, 12 - signatureLength);
            signatureParts.push(part);
            signatureLength += part.length;
          }
          callback(null, chunk);
        },
      });
      upload.size = () => size;
      upload.sha256 = () => hash.digest('hex');
      upload.signature = () => Buffer.concat(signatureParts);
      writePromise = storage.writeStream(file, temporary.path, inspect).catch((error) => {
        parseError = parseError || error;
      });
    });
    parser.on('field', () => { parseError = httpError(400, 'Unexpected form field.'); });
    parser.on('fieldsLimit', () => { parseError = httpError(400, 'Unexpected form field.'); });
    parser.on('filesLimit', () => { parseError = httpError(400, 'Upload exactly one file.'); });
    parser.on('partsLimit', () => { parseError = httpError(400, 'Upload exactly one file.'); });
    parser.on('error', () => reject(parseError || httpError(400, 'Could not read the multipart upload.')));
    parser.on('finish', async () => {
      try {
        if (writePromise) await writePromise;
        if (parseError) throw parseError;
        if (!upload) throw httpError(400, 'Choose an image to upload.');
        upload.tempKey = temporary.key;
        upload.type = detectType(upload.signature());
        upload.extension = path.extname(upload.filename).toLowerCase();
        if (!upload.size()) throw httpError(400, 'The selected file is empty.');
        if (!upload.type || !upload.type.extensions.includes(upload.extension)
          || upload.type.mime !== upload.declaredMime) {
          throw httpError(415, 'File content, MIME type and extension must match an allowed attachment type.');
        }
        if (upload.type.kind === 'pdf' && !PDF_ENABLED) throw httpError(415, 'PDF attachments are disabled.');
        upload.sha256 = upload.sha256();
        upload.size = upload.size();
        resolve();
      } catch (error) {
        reject(error);
      }
    });
    req.once('aborted', () => reject(httpError(400, 'Upload was interrupted.')));
    req.pipe(parser);
    });
  } catch (error) {
    if (writePromise) await writePromise;
    await storage.remove(temporary.key);
    throw error;
  }
  return upload;
}

async function saveMetadata({ id, channel, user, upload, storageKey }) {
  return db.transaction(async () => {
    await db.prepare('INSERT OR IGNORE INTO chat_attachment_quotas (user_id,bytes_used) VALUES (?,0)').run(user.id);
    const reserved = await db.prepare(`UPDATE chat_attachment_quotas
      SET bytes_used=bytes_used+?
      WHERE user_id=? AND bytes_used+?<=?`).run(upload.size, user.id, upload.size, USER_QUOTA);
    if (reserved.changes !== 1) throw quotaError();
    await db.prepare(`INSERT INTO chat_attachments
      (id,message_id,channel_id,uploader_id,storage_key,kind,mime,size,sha256,scan_status,created_at,deleted_at,original_name)
      VALUES (?,NULL,?,?,?,?,?,?,?,?,?,NULL,?)`)
      .run(id, channel.id, user.id, storageKey, upload.type.kind, upload.type.mime, upload.size,
        upload.sha256, 'pending', now(), upload.filename);
    await audit(user.id, 'chat_attachment_upload', 'chat_attachment', null, {
      attachment_id: id, channel_id: channel.id, size: upload.size, scan_status: 'pending',
    });
  })();
}

async function finishScan(id, storageKey, scanStatus, userId, channelId) {
  await db.transaction(async () => {
    const updated = await db.prepare(`UPDATE chat_attachments SET storage_key=?,scan_status=?
      WHERE id=? AND scan_status='pending' AND deleted_at IS NULL`).run(storageKey, scanStatus, id);
    if (updated.changes !== 1) throw new Error('Attachment scan state changed unexpectedly');
    await audit(userId, 'chat_attachment_scan', 'chat_attachment', null, {
      attachment_id: id, channel_id: channelId, scan_status: scanStatus,
    });
  })();
}

r.get('/chat/attachments/capability', auth, async (_req, res) => {
  const ready = await tablesReady(db);
  const mediaStorage = await storage.inspectAvailability();
  const voiceStatus = await voiceStorage.inspectAvailability();
  const scannerAvailable = ready && mediaStorage.available ? await scanner.isAvailable() : false;
  const reason = !ready ? 'not_ready'
    : !mediaStorage.available ? mediaStorage.reason
      : scannerAvailable ? null : 'scanner_unavailable';
  res.json({
    attachmentsEnabled: ready && mediaStorage.available && scannerAvailable,
    imageEnabled: ready && mediaStorage.available && scannerAvailable,
    imageMaxBytes: IMAGE_LIMIT,
    userQuotaBytes: USER_QUOTA,
    voiceNotesEnabled: voiceStatus.available,
    voiceNotesReason: voiceStatus.reason,
    voiceNotesDetail: voiceStatus.detail || null,
    reason,
  });
});

r.post('/channels/:id/attachments', auth, uploadLimiter, async (req, res) => {
  const channel = await db.prepare('SELECT * FROM channels WHERE id=?').get(req.params.id);
  if (!channel || !getChannel(req.user, channel)) return res.status(channel ? 403 : 404).json({ error: channel ? 'No access' : 'Chat board not found' });
  if (req.user.role === 'auditor') return res.status(403).json({ error: 'Auditors have read-only access' });
  if (!await requireAttachmentTables(res)) return;

  const mediaStorage = await storage.inspectAvailability();
  if (!mediaStorage.available) {
    const message = 'Chat attachments are not available yet.';
    return res.status(503).json({ error: message, code: mediaStorage.reason });
  }

  const used = await currentQuota(req.user.id);
  if (used >= USER_QUOTA) return res.status(413).json({ error: quotaError().message });
  try {
    await storage.ensureDirectories();
    await checkDiskFloor();
  } catch (error) {
    return res.status(error.status || 503).json({ error: error.status ? error.message : 'Upload storage is unavailable.' });
  }

  const id = crypto.randomUUID();
  let upload;
  let finalKey;
  let quarantineKey;
  let metadataSaved = false;
  try {
    upload = await receiveUpload(req, id);
    if (used + upload.size > USER_QUOTA) throw quotaError();
    await checkDiskFloor(upload.size);
    quarantineKey = `quarantine/${id}${upload.extension}`;
    await storage.move(upload.tempKey, quarantineKey);
    finalKey = quarantineKey;
    await saveMetadata({ id, channel, user: req.user, upload, storageKey: quarantineKey });
    metadataSaved = true;

    let scanStatus = 'clean';
    let scanError;
    try {
      const result = await scanner.scanFile(storage.storagePath(quarantineKey));
      if (result.status === 'infected') scanStatus = 'infected';
      else if (result.status !== 'clean') throw new Error('Malware scanner returned an unsupported result');
    } catch (error) {
      scanStatus = 'error';
      scanError = error;
    }

    if (scanStatus === 'clean') {
      finalKey = `objects/${id}${upload.extension}`;
      await storage.move(quarantineKey, finalKey);
    }
    await finishScan(id, finalKey, scanStatus, req.user.id, channel.id);

    if (scanStatus === 'infected') return res.status(422).json({ error: 'The attachment was rejected by the malware scanner.', attachment_id: id });
    if (scanStatus === 'error') {
      console.error('Chat attachment scanner rejected upload because it was unavailable.', { attachment_id: id, message: scanError.message });
      return res.status(503).json({ error: 'Malware scanner is unavailable; this upload was quarantined.', attachment_id: id });
    }
    res.status(201).json({
      id,
      channel_id: channel.id,
      kind: upload.type.kind,
      mime: upload.type.mime,
      size: upload.size,
      scan_status: scanStatus,
      original_name: upload.filename,
    });
  } catch (error) {
    if (metadataSaved) {
      if (finalKey && finalKey.startsWith('objects/')) {
        try {
          await storage.move(finalKey, quarantineKey);
          finalKey = quarantineKey;
        } catch (cleanupError) {
          console.error('Could not return an uncommitted attachment to quarantine.', { attachment_id: id, message: cleanupError.message });
        }
      }
      try {
        await finishScan(id, finalKey || quarantineKey, 'error', req.user.id, channel.id);
      } catch (stateError) {
        console.error('Could not persist failed chat attachment scan state.', { attachment_id: id, message: stateError.message });
      }
    } else {
      try {
        if (finalKey) await storage.remove(finalKey);
        else if (upload && upload.tempKey) await storage.remove(upload.tempKey);
      } catch (cleanupError) {
        console.error('Failed chat attachment upload left a partial file.', { attachment_id: id, message: cleanupError.message });
        return res.status(500).json({ error: 'Upload failed and its temporary file could not be removed; contact an administrator.' });
      }
    }
    const status = error.status || 500;
    const message = error.status ? error.message : 'Could not safely store this attachment.';
    if (!error.status) console.error('Chat attachment upload failed.', { message: error.message });
    res.status(status).json({ error: message });
  }
});

r.get('/attachments/:id', auth, async (req, res) => {
  if (!await requireAttachmentTables(res)) return;
  const attachment = await db.prepare(`SELECT a.*, c.department_id
    FROM chat_attachments a JOIN channels c ON c.id=a.channel_id
    WHERE a.id=? AND a.scan_status='clean' AND a.deleted_at IS NULL AND a.message_id IS NOT NULL`).get(req.params.id);
  if (!attachment) return res.status(404).json({ error: 'Attachment not found' });
  if (attachment.department_id !== null && !canAccessDept(req.user, attachment.department_id)) {
    return res.status(403).json({ error: 'No access' });
  }

  let file;
  try {
    file = storage.storagePath(attachment.storage_key);
    const stat = await fs.promises.stat(file);
    res.set({
      'Cache-Control': 'private, no-store',
      'Content-Disposition': `${attachment.kind === 'image' ? 'inline' : 'attachment'}; filename="${attachment.original_name.replace(/[^\x20-\x7e]|["\\;]/g, '_')}"`,
      'Content-Length': stat.size,
      'Content-Type': attachment.mime,
      'X-Content-Type-Options': 'nosniff',
    });
    await storage.stream(attachment.storage_key, res);
  } catch (error) {
    if (error.code === 'ENOENT') return res.status(404).json({ error: 'Attachment file is unavailable' });
    throw error;
  }
});

r.delete('/attachments/:id', auth, async (req, res) => {
  if (!await requireAttachmentTables(res)) return;
  const attachment = await db.prepare(`SELECT a.*, c.department_id, uploader.role AS uploader_role
    FROM chat_attachments a JOIN channels c ON c.id=a.channel_id
    JOIN users uploader ON uploader.id=a.uploader_id
    WHERE a.id=? AND a.deleted_at IS NULL`).get(req.params.id);
  if (!attachment) return res.status(404).json({ error: 'Attachment not found' });
  if (attachment.department_id !== null && !canAccessDept(req.user, attachment.department_id)) {
    return res.status(403).json({ error: 'No access' });
  }
  if (['auditor', 'itadmin'].includes(req.user.role)) {
    return res.status(403).json({ error: 'This role cannot delete chat attachments' });
  }
  const uploaderOwnsAttachment = Number(attachment.uploader_id) === Number(req.user.id);
  const actorRank = ROLE_RANK[req.user.role] || 0;
  const uploaderRank = ROLE_RANK[attachment.uploader_role] || 0;
  if (!uploaderOwnsAttachment
    && (!actorRank || actorRank <= uploaderRank
      || !(attachment.department_id
        ? canManageDept(req.user, attachment.department_id)
        : req.user.role === 'owner'))) {
    return res.status(403).json({ error: 'Only the uploader or a higher-ranked channel manager can delete this attachment' });
  }

  await db.transaction(async () => {
    const quota = await db.prepare(`UPDATE chat_attachment_quotas SET bytes_used=bytes_used-?
      WHERE user_id=? AND bytes_used>=?`).run(attachment.size, attachment.uploader_id, attachment.size);
    if (quota.changes !== 1) throw new Error('Attachment quota accounting is inconsistent');
    const removed = await db.prepare(`UPDATE chat_attachments SET deleted_at=?
      WHERE id=? AND deleted_at IS NULL`).run(now(), attachment.id);
    if (removed.changes !== 1) throw new Error('Attachment was already deleted');
    await audit(req.user.id, 'chat_attachment_delete', 'chat_attachment', null, {
      attachment_id: attachment.id, channel_id: attachment.channel_id,
    });
  })();
  try {
    await storage.remove(attachment.storage_key);
  } catch (error) {
    console.error('Deleted chat attachment file could not be removed from disk.', { attachment_id: attachment.id, message: error.message });
    return res.status(500).json({ error: 'Attachment was removed from chat, but its file could not be removed from disk.' });
  }
  res.json({ ok: true });
});

module.exports = r;
