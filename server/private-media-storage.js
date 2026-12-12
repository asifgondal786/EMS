'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(process.env.PRIVATE_MEDIA_DIR || path.join(__dirname, '..', 'uploads', 'private-media'));
const storageErrorCodes = new Set(['EACCES', 'EBUSY', 'EEXIST', 'EIO', 'ENOENT', 'ENOSPC', 'ENOTDIR', 'EPERM', 'EROFS']);

async function inspectAvailability() {
  if (process.env.VERCEL) return { available: false, reason: 'storage_not_durable' };

  const probePath = path.join(root, `.ecms-media-probe-${crypto.randomUUID()}`);
  let created = false;
  try {
    await fs.promises.mkdir(root, { recursive: true, mode: 0o750 });
    const probe = await fs.promises.open(probePath, 'wx', 0o600);
    created = true;
    try {
      await probe.writeFile(Buffer.from([0]));
    } finally {
      await probe.close();
    }
    await fs.promises.unlink(probePath);
    created = false;
    return { available: true, reason: null };
  } catch (error) {
    if (created) {
      try {
        await fs.promises.unlink(probePath);
      } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') {
          console.error('Could not remove private media storage probe.', { code: cleanupError.code || 'UNKNOWN' });
        }
      }
    }
    if (storageErrorCodes.has(error.code)) {
      return { available: false, reason: 'storage_unavailable' };
    }
    throw error;
  }
}

module.exports = { inspectAvailability, root };
