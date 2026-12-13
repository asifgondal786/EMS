'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const BUCKET = 'ecms-field-files';
const ROOT = path.resolve(process.env.PRIVATE_FIELD_FILE_DIR
  || path.join(__dirname, '..', 'uploads', 'private-field-files'));
const HEALTH_CACHE_MS = 60 * 1000;
const EXTENSIONS = Object.freeze({
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
});
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const localKeyPattern = new RegExp(`^local/${UUID}\\.(?:jpg|png|webp|pdf)$`, 'i');
const remoteKeyPattern = new RegExp(`^supabase/${UUID}\\.(?:jpg|png|webp|pdf)$`, 'i');
const STORAGE_ERRORS = new Set(['EACCES', 'EBUSY', 'EEXIST', 'EIO', 'ENOENT', 'ENOSPC', 'ENOTDIR', 'EPERM', 'EROFS']);

let healthCache = null;
let injectedBackend = null;
const testObjects = new Map();

function storageError(status, message) {
  return Object.assign(new Error(message), { status });
}

function checkedKey(key, pattern) {
  if (typeof key !== 'string' || !pattern.test(key)) throw storageError(400, 'Invalid field file storage key');
  return key;
}

function localPath(key) {
  checkedKey(key, localKeyPattern);
  const file = path.resolve(ROOT, key.slice('local/'.length));
  if (!file.startsWith(`${ROOT}${path.sep}`)) throw storageError(400, 'Invalid field file storage key');
  return file;
}

function remoteConfig() {
  let base;
  try { base = new URL(process.env.SUPABASE_URL || ''); }
  catch { return null; }
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (base.protocol !== 'https:' || !serviceKey) return null;
  return { base: base.origin, serviceKey };
}

function remoteObjectUrl(base, key) {
  checkedKey(key, remoteKeyPattern);
  const objectKey = key.slice('supabase/'.length).split('/').map(encodeURIComponent).join('/');
  return `${base}/storage/v1/object/${BUCKET}/${objectKey}`;
}

async function localHealth() {
  if (process.env.VERCEL) return { available: false, reason: 'storage_not_durable' };
  const probePath = path.join(ROOT, `.ecms-field-file-probe-${crypto.randomUUID()}`);
  let created = false;
  try {
    await fs.promises.mkdir(ROOT, { recursive: true, mode: 0o750 });
    const probe = await fs.promises.open(probePath, 'wx', 0o600);
    created = true;
    try { await probe.writeFile(Buffer.from([0])); }
    finally { await probe.close(); }
    await fs.promises.unlink(probePath);
    created = false;
    return { available: true, reason: null };
  } catch (error) {
    if (created) {
      try { await fs.promises.unlink(probePath); }
      catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') {
          console.error('Could not remove private field file storage probe.', { code: cleanupError.code || 'UNKNOWN' });
        }
      }
    }
    if (STORAGE_ERRORS.has(error.code)) return { available: false, reason: 'storage_unavailable' };
    throw error;
  }
}

const localBackend = {
  async put(key, bytes) {
    const file = localPath(key);
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o750 });
    await fs.promises.writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
  },
  async get(key) {
    const bytes = await fs.promises.readFile(localPath(key));
    if (!bytes.length || bytes.length >= 3 * 1024 * 1024) {
      throw storageError(502, 'Stored field file exceeds the allowed size');
    }
    return bytes;
  },
  async delete(key) {
    try { await fs.promises.unlink(localPath(key)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  },
  health: localHealth,
};

const supabaseBackend = {
  async put(key, bytes, contentType) {
    checkedKey(key, remoteKeyPattern);
    const config = remoteConfig();
    if (!config) throw storageError(503, 'Private field file storage is not configured');
    const response = await fetch(remoteObjectUrl(config.base, key), {
      method: 'POST',
      headers: {
        apikey: config.serviceKey,
        Authorization: `Bearer ${config.serviceKey}`,
        'Content-Type': contentType,
        'Cache-Control': 'no-store',
        'x-upsert': 'false',
      },
      body: bytes,
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw storageError(response.status === 413 ? 413 : 502, 'Could not store private field file');
  },
  async get(key) {
    checkedKey(key, remoteKeyPattern);
    const config = remoteConfig();
    if (!config) throw storageError(503, 'Private field file storage is not configured');
    const response = await fetch(remoteObjectUrl(config.base, key), {
      headers: { apikey: config.serviceKey, Authorization: `Bearer ${config.serviceKey}` },
      signal: AbortSignal.timeout(15000),
    });
    if (response.status === 404) throw storageError(404, 'Field file not found');
    if (!response.ok) throw storageError(502, 'Could not load private field file');
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length || bytes.length >= 3 * 1024 * 1024) {
      throw storageError(502, 'Stored field file exceeds the allowed size');
    }
    return bytes;
  },
  async delete(key) {
    checkedKey(key, remoteKeyPattern);
    const config = remoteConfig();
    if (!config) throw storageError(503, 'Private field file storage is not configured');
    const objectKey = key.slice('supabase/'.length);
    const response = await fetch(`${config.base}/storage/v1/object/${BUCKET}`, {
      method: 'DELETE',
      headers: {
        apikey: config.serviceKey,
        Authorization: `Bearer ${config.serviceKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ prefixes: [objectKey] }),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw storageError(502, 'Could not remove private field file');
  },
  async health() {
    const config = remoteConfig();
    if (!config) return { available: false, reason: 'storage_not_durable', detail: 'storage_not_configured' };
    try {
      const response = await fetch(`${config.base}/storage/v1/bucket/${BUCKET}`, {
        headers: { apikey: config.serviceKey, Authorization: `Bearer ${config.serviceKey}` },
        signal: AbortSignal.timeout(5000),
      });
      if (response.ok) return { available: true, reason: null };
      return {
        available: false,
        reason: 'storage_not_durable',
        detail: response.status === 404 ? 'bucket_not_configured' : 'storage_health_failed',
      };
    } catch {
      return { available: false, reason: 'storage_unavailable', detail: 'storage_health_failed' };
    }
  },
};

const memoryTestBackend = {
  async put(key, bytes, contentType) {
    if (!Object.hasOwn(EXTENSIONS, contentType)) {
      throw storageError(415, 'Field file content type is not allowed by the private bucket');
    }
    testObjects.set(key, Buffer.from(bytes));
  },
  async get(key) {
    const bytes = testObjects.get(key);
    if (!bytes) throw storageError(404, 'Field file not found');
    return Buffer.from(bytes);
  },
  async delete(key) { testObjects.delete(key); },
  async health() { return { available: true, reason: null }; },
};

function selectedBackend() {
  if (process.env.NODE_ENV === 'test' && process.env.ECMS_TEST_FIELD_FILE_STORAGE === 'memory') {
    return { backend: injectedBackend || memoryTestBackend, name: 'supabase' };
  }
  const configured = Boolean(process.env.SUPABASE_URL || process.env.SUPABASE_SERVICE_ROLE_KEY);
  if (process.env.VERCEL || configured) return { backend: supabaseBackend, name: 'supabase' };
  return { backend: localBackend, name: 'local' };
}

async function inspectAvailability() {
  const selected = selectedBackend();
  const config = selected.name === 'supabase' ? remoteConfig() : null;
  const cacheKey = `${selected.name}:${process.env.VERCEL ? 'vercel' : 'persistent'}:${config ? config.base : 'unconfigured'}:${process.env.ECMS_TEST_FIELD_FILE_STORAGE || ''}`;
  if (healthCache && healthCache.key === cacheKey && Date.now() - healthCache.checkedAt < HEALTH_CACHE_MS) {
    return healthCache.result;
  }
  let result;
  try { result = await selected.backend.health(); }
  catch { result = { available: false, reason: 'storage_unavailable', detail: 'storage_health_failed' }; }
  healthCache = { checkedAt: Date.now(), key: cacheKey, result };
  return result;
}

function createKey(fileId, mimeType) {
  const extension = EXTENSIONS[mimeType];
  if (!extension) throw storageError(415, 'Field file type is not allowed');
  return `${selectedBackend().name}/${fileId}.${extension}`;
}

async function put(key, bytes, contentType) {
  const selected = selectedBackend();
  checkedKey(key, selected.name === 'local' ? localKeyPattern : remoteKeyPattern);
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length >= 3 * 1024 * 1024) {
    throw storageError(413, 'Files must be smaller than 3 MB');
  }
  if (!Object.hasOwn(EXTENSIONS, contentType)) throw storageError(415, 'Field file type is not allowed');
  await selected.backend.put(key, bytes, contentType);
}

function backendForKey(key) {
  if (typeof key !== 'string') throw storageError(400, 'Invalid field file storage key');
  if (key.startsWith('local/')) return localBackend;
  if (key.startsWith('supabase/')) {
    const selected = selectedBackend();
    return selected.name === 'supabase' ? selected.backend : supabaseBackend;
  }
  throw storageError(400, 'Invalid field file storage key');
}

async function get(key) { return backendForKey(key).get(key); }
async function remove(key) { return backendForKey(key).delete(key); }

function resetHealthCache() { healthCache = null; }

function injectBackendForTests(backend) {
  if (process.env.NODE_ENV !== 'test' || process.env.ECMS_TEST_FIELD_FILE_STORAGE !== 'memory') {
    throw new Error('Field file test backend injection is available only in explicitly enabled tests');
  }
  if (backend !== null && (!backend || ['put', 'get', 'delete', 'health'].some((method) => typeof backend[method] !== 'function'))) {
    throw new TypeError('Field file test backend must implement put, get, delete, and health');
  }
  injectedBackend = backend;
  testObjects.clear();
  resetHealthCache();
}

module.exports = {
  BUCKET,
  createKey,
  get,
  injectBackendForTests,
  inspectAvailability,
  put,
  remove,
  resetHealthCache,
};
