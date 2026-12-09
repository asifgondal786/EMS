'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const scanner = require('../server/chat-attachment-scanner');
const storage = require('../server/chat-attachment-storage');

const MiB = 1024 * 1024;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jxioAAAAASUVORK5CYII=', 'base64');

async function run({ base, tokens, api, db, proofId, voiceId }) {
  const channels = (await api('GET', '/api/channels', null, 'tech.elec')).data;
  assert(Array.isArray(channels), `tech channel fixture response was not an array: ${JSON.stringify(channels)}`);
  const department = (await api('GET', '/api/departments', null, 'tech.elec')).data[0];
  const board = channels.find((channel) => Number(channel.department_id) === Number(department.id));
  const otherDepartment = (await api('GET', '/api/departments', null, 'ssr.op1')).data[0];
  const otherBoard = (await api('GET', '/api/channels', null, 'ssr.op1')).data
    .find((channel) => Number(channel.department_id) === Number(otherDepartment.id));
  assert(board, 'technical channel fixture exists');
  assert(otherBoard, 'other-department channel fixture exists');
  let scan = 'clean';
  scanner.setScannerForTests(async () => {
    if (scan === 'unavailable') throw new Error('simulated scanner outage');
    return { status: scan };
  });

  async function upload(filename, bytes = png, mime = 'image/png', who = 'tech.elec') {
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: mime }), filename);
    const response = await fetch(`${base}/api/channels/${board.id}/attachments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokens[who]}` },
      body: form,
    });
    const data = await response.json();
    console.log(`  CHAT-3 upload fixture: ${filename} -> ${response.status}`);
    return { status: response.status, data };
  }

  try {
    await storage.ensureDirectories();
    const mismatch = await upload('spoof.jpg', Buffer.from('MZ executable'), 'image/jpeg');
    assert.equal(mismatch.status, 415, `file signature must agree with MIME and extension: ${JSON.stringify(mismatch.data)}`);
    const deniedMime = await upload('vector.svg', Buffer.from('<svg></svg>'), 'image/svg+xml');
    assert.equal(deniedMime.status, 415, 'SVG is not in the chat allowlist');
    const oversized = await upload('large.png', Buffer.alloc(5 * MiB + 1, 0), 'image/png');
    assert.equal(oversized.status, 413, 'server rejects image size above 5 MiB');
    const pdf = await upload('future.pdf', Buffer.from('%PDF-1.7\n'), 'application/pdf');
    assert.equal(pdf.status, 415, 'PDF remains disabled by default');
    const traversal = await upload('..\\..\\private\\photo.png');
    assert.equal(traversal.status, 201);
    assert(!/[\\/]/.test(traversal.data.original_name), 'original filename is sanitized to a display name');
    assert.equal(traversal.data.scan_status, 'clean');
    assert.equal((await api('GET', `/api/attachments/${traversal.data.id}`, null, 'tech.elec')).status, 404,
      'unlinked attachments cannot be downloaded');

    const outsiderUpload = await upload('outsider.png', png, 'image/png', 'ssr.op1');
    assert.equal(outsiderUpload.status, 403, 'other-department user cannot upload to this channel');
    const auditorUpload = await upload('auditor.png', png, 'image/png', 'auditor');
    assert.equal(auditorUpload.status, 403, 'auditor remains read-only');

    const crossChannelLink = await api('POST', `/api/channels/${otherBoard.id}/messages`, {
      kind: 'discussion', body: '', attachment_ids: [traversal.data.id],
    }, 'tech.elec');
    assert.equal(crossChannelLink.status, 403, 'attachment cannot be linked from another department');

    const message = await api('POST', `/api/channels/${board.id}/messages`, {
      kind: 'discussion',
      body: '',
      client_id: 'fa81cd41-4f4d-4caf-89f2-4c7e38f71001',
      attachment_ids: [traversal.data.id],
    }, 'tech.elec');
    assert.equal(message.status, 201, message.data.error);
    assert.equal(message.data.attachments[0].id, traversal.data.id);

    const loggedOut = await fetch(`${base}/api/attachments/${traversal.data.id}`);
    assert.equal(loggedOut.status, 401, 'logged-out download is denied');
    const outsider = await api('GET', `/api/attachments/${traversal.data.id}`, null, 'ssr.op1');
    assert.equal(outsider.status, 403, 'other-department download is denied');
    const auditor = await fetch(`${base}/api/attachments/${traversal.data.id}`, {
      headers: { Authorization: `Bearer ${tokens.auditor}` },
    });
    assert.equal(auditor.status, 200, 'auditor can read an attachment in an authorized channel');
    assert.equal(auditor.headers.get('content-type'), 'image/png');
    assert.equal(auditor.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(auditor.headers.get('cache-control'), 'private, no-store');
    assert.equal(Buffer.from(await auditor.arrayBuffer()).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');

    const attachmentRow = db.prepare('SELECT storage_key,size FROM chat_attachments WHERE id=?').get(traversal.data.id);
    const quotaBeforeDelete = db.prepare('SELECT bytes_used FROM chat_attachment_quotas WHERE user_id=?').get(
      db.prepare('SELECT uploader_id FROM chat_attachments WHERE id=?').get(traversal.data.id).uploader_id,
    ).bytes_used;
    assert.equal((await api('DELETE', `/api/attachments/${traversal.data.id}`, null, 'ssr.op1')).status, 403);
    assert.equal((await api('DELETE', `/api/attachments/${traversal.data.id}`, null, 'tech.elec')).status, 200);
    const quotaAfterDelete = db.prepare('SELECT bytes_used FROM chat_attachment_quotas WHERE user_id=?').get(
      db.prepare('SELECT uploader_id FROM chat_attachments WHERE id=?').get(traversal.data.id).uploader_id,
    ).bytes_used;
    assert.equal(quotaBeforeDelete - quotaAfterDelete, attachmentRow.size, 'soft delete releases the exact accounted bytes');
    assert.equal(fs.existsSync(storage.storagePath(attachmentRow.storage_key)), false);
    assert.equal((await api('GET', `/api/attachments/${traversal.data.id}`, null, 'tech.elec')).status, 404);

    scan = 'infected';
    const infected = await upload('infected.png');
    assert.equal(infected.status, 422);
    assert.equal(db.prepare('SELECT scan_status FROM chat_attachments WHERE id=?').get(infected.data.attachment_id).scan_status, 'infected');
    assert.equal((await api('GET', `/api/attachments/${infected.data.attachment_id}`, null, 'tech.elec')).status, 404);
    assert.equal((await api('DELETE', `/api/attachments/${infected.data.attachment_id}`, null, 'tech.elec')).status, 200);

    scan = 'unavailable';
    const unavailable = await upload('scanner-down.png');
    assert.equal(unavailable.status, 503);
    assert.equal(db.prepare('SELECT scan_status FROM chat_attachments WHERE id=?').get(unavailable.data.attachment_id).scan_status, 'error');
    assert.equal((await api('GET', `/api/attachments/${unavailable.data.attachment_id}`, null, 'tech.elec')).status, 404);
    console.log('  PASS unavailable scanner quarantines and hides attachment');
    assert.equal((await api('DELETE', `/api/attachments/${unavailable.data.attachment_id}`, null, 'tech.elec')).status, 200);
    console.log('  PASS quarantined attachment removal');

    const quotaUser = db.prepare('SELECT id FROM users WHERE username=?').get('tech.elec').id;
    db.prepare(`INSERT INTO chat_attachment_quotas(user_id,bytes_used) VALUES (?,?)
      ON CONFLICT(user_id) DO UPDATE SET bytes_used=excluded.bytes_used`).run(quotaUser, 100 * MiB);
    const quotaRejected = await upload('quota.png');
    assert.equal(quotaRejected.status, 413, 'per-user quota is checked before accepting another file');
    const actualBytes = db.prepare(`SELECT COALESCE(SUM(size),0) AS bytes FROM chat_attachments
      WHERE uploader_id=? AND deleted_at IS NULL`).get(quotaUser).bytes;
    db.prepare('UPDATE chat_attachment_quotas SET bytes_used=? WHERE user_id=?').run(actualBytes, quotaUser);

    const originalFreeSpace = storage.freeSpace;
    storage.freeSpace = async () => ({ availableBytes: 0, totalBytes: 100 });
    try {
      const diskRejected = await upload('low-disk.png');
      assert.equal(diskRejected.status, 507, 'disk free-space floor blocks uploads');
    } finally {
      storage.freeSpace = originalFreeSpace;
    }

    const originalWriteStream = storage.writeStream;
    const rowCountBefore = db.prepare('SELECT COUNT(*) AS count FROM chat_attachments').get().count;
    storage.writeStream = async (input) => {
      input.resume();
      throw new Error('simulated atomic write failure');
    };
    try {
      let failedWrite;
      try {
        failedWrite = await upload('write-failure.png');
      } catch (error) {
        console.error('  CHAT-3 atomic-write fixture fetch error', error.stack || error.message);
        throw error;
      }
      assert.equal(failedWrite.status, 500);
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM chat_attachments').get().count, rowCountBefore,
        'failed storage write creates no metadata row');
    } finally {
      storage.writeStream = originalWriteStream;
    }

    if (proofId) assert(fs.existsSync(path.join(process.env.PRIVATE_MEDIA_DIR, `${proofId}.png`))
      || fs.readdirSync(process.env.PRIVATE_MEDIA_DIR).some((name) => name.startsWith(proofId)),
    'legacy task proof stays outside the attachment namespace');
    if (voiceId) assert(fs.existsSync(path.join(process.env.PRIVATE_MEDIA_DIR, `voice-${voiceId}.webm`)),
      'legacy voice note stays untouched');
    assert(!fs.readdirSync(storage.attachmentRoot, { recursive: true }).some((name) => String(name).endsWith('.part')),
      'temporary uploads are not retained after handled outcomes');
  } finally {
    scanner.setScannerForTests(null);
  }
}

module.exports = { run };
