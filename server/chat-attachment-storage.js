'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const privateMediaStorage = require('./private-media-storage');

const mediaRoot = privateMediaStorage.root;
const attachmentRoot = path.join(mediaRoot, 'chat-attachments');
const quarantineRoot = path.join(attachmentRoot, 'quarantine');
const objectRoot = path.join(attachmentRoot, 'objects');

async function ensureDirectories() {
  await fs.promises.mkdir(quarantineRoot, { recursive: true, mode: 0o750 });
  await fs.promises.mkdir(objectRoot, { recursive: true, mode: 0o750 });
}

function storagePath(key) {
  if (typeof key !== 'string' || !/^(?:quarantine|objects)\/[0-9a-f-]{36}\.(?:part|jpg|jpeg|png|webp|pdf)$/i.test(key)) {
    throw new Error('Invalid attachment storage key');
  }
  const resolved = path.resolve(attachmentRoot, key);
  if (!resolved.startsWith(`${attachmentRoot}${path.sep}`)) throw new Error('Attachment storage path is outside its root');
  return resolved;
}

function createTemporaryFile(id) {
  return {
    key: `quarantine/${id}.part`,
    path: storagePath(`quarantine/${id}.part`),
  };
}

async function writeStream(input, output, transform) {
  await ensureDirectories();
  await pipeline(input, transform, fs.createWriteStream(output, { flags: 'wx', mode: 0o640 }));
}

async function move(fromKey, toKey) {
  await fs.promises.rename(storagePath(fromKey), storagePath(toKey));
}

async function remove(key) {
  try {
    await fs.promises.unlink(storagePath(key));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function freeSpace() {
  const stats = await fs.promises.statfs(mediaRoot);
  return {
    availableBytes: Number(stats.bavail) * Number(stats.bsize),
    totalBytes: Number(stats.blocks) * Number(stats.bsize),
  };
}

async function stream(key, response) {
  const input = fs.createReadStream(storagePath(key));
  input.on('error', (error) => {
    if (!response.headersSent) response.status(404).json({ error: 'Attachment file is unavailable' });
    else response.destroy(error);
  });
  input.pipe(response);
}

module.exports = {
  attachmentRoot,
  createTemporaryFile,
  ensureDirectories,
  freeSpace,
  move,
  remove,
  inspectAvailability: privateMediaStorage.inspectAvailability,
  storagePath,
  stream,
  writeStream,
};
