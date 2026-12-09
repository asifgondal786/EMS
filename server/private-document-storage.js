const fs = require('node:fs');
const path = require('node:path');
const { dialect } = require('./db');

const BUCKET = 'ecms-clerical-documents';
const localRoot = process.env.PRIVATE_DOCUMENT_DIR || path.join(__dirname, '..', 'uploads', 'private-documents');
const storageError = (status, message) => Object.assign(new Error(message), { status });
const validKey = (key) => /^\d+\/\d+\/\d+\/[0-9a-f-]{36}\.pdf$/i.test(key);

function useLocalStorage() {
  if (dialect === 'sqlite') return true;
  if (process.env.ECMS_PG_SMOKE_LOCAL !== '1') return false;
  let hostname;
  try { hostname = new URL(process.env.DATABASE_URL || '').hostname; }
  catch { throw storageError(500, 'Local PostgreSQL smoke storage requires a loopback DATABASE_URL'); }
  if (!['localhost', '127.0.0.1', '::1'].includes(hostname)) {
    throw storageError(500, 'Local PostgreSQL smoke storage requires a loopback DATABASE_URL');
  }
  return true;
}

function localPath(key) {
  if (!validKey(key)) throw storageError(400, 'Invalid document storage key');
  const file = path.resolve(localRoot, ...key.split('/'));
  if (!file.startsWith(path.resolve(localRoot) + path.sep)) throw storageError(400, 'Invalid document storage key');
  return file;
}

function remoteConfig() {
  let base;
  try { base = new URL(process.env.SUPABASE_URL || ''); } catch { throw storageError(503, 'Private document storage is not configured'); }
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (base.protocol !== 'https:' || !key) throw storageError(503, 'Private document storage is not configured');
  return { base: base.origin, key };
}

function remoteObjectUrl(base, key) {
  const parts = key.split('/').map(encodeURIComponent).join('/');
  return `${base}/storage/v1/object/${BUCKET}/${parts}`;
}

async function upload(key, bytes) {
  if (!validKey(key)) throw storageError(400, 'Invalid document storage key');
  if (useLocalStorage()) {
    const file = localPath(key);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
    return;
  }
  const { base, key: serviceKey } = remoteConfig();
  const response = await fetch(remoteObjectUrl(base, key), {
    method: 'POST',
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/pdf',
      'Cache-Control': 'no-store',
      'x-upsert': 'false',
    },
    body: bytes,
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw storageError(response.status === 413 ? 413 : 502, 'Could not store private document PDF');
}

async function download(key) {
  if (!validKey(key)) throw storageError(400, 'Invalid document storage key');
  if (useLocalStorage()) return fs.promises.readFile(localPath(key));
  const { base, key: serviceKey } = remoteConfig();
  const response = await fetch(remoteObjectUrl(base, key), {
    headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
    signal: AbortSignal.timeout(15000),
  });
  if (response.status === 404) throw storageError(404, 'Document PDF not found');
  if (!response.ok) throw storageError(502, 'Could not load private document PDF');
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > 3 * 1024 * 1024) throw storageError(502, 'Stored document PDF exceeds the allowed size');
  return bytes;
}

async function remove(key) {
  if (!validKey(key)) throw storageError(400, 'Invalid document storage key');
  if (useLocalStorage()) {
    try { await fs.promises.unlink(localPath(key)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    return;
  }
  const { base, key: serviceKey } = remoteConfig();
  const response = await fetch(`${base}/storage/v1/object/${BUCKET}`, {
    method: 'DELETE',
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ prefixes: [key] }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw storageError(502, 'Could not remove private document PDF');
}

module.exports = { upload, download, remove };
