'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { root, inspectAvailability: inspectLocalAvailability } = require('./private-media-storage');

const BUCKET = 'ecms-chat-voice';
const MAX_BYTES = 2 * 1024 * 1024;
const ALLOWED_MIME_TYPES = Object.freeze(['audio/webm', 'audio/mp4']);
const HEALTH_CACHE_MS = 60 * 1000;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const localKeyPattern = new RegExp(`^local/${UUID}\\.(?:webm|m4a)$`, 'i');
const remoteKeyPattern = new RegExp(`^supabase/${UUID}\\.(?:webm|m4a)$`, 'i');

let healthCache = null;
const testObjects = new Map();
let testBackend = null;

function storageError(status, message) {
  return Object.assign(new Error(message), { status });
}

function checkedKey(key, pattern) {
  if (typeof key !== 'string' || !pattern.test(key)) throw storageError(400, 'Invalid voice note storage key');
  return key;
}

function normalizeContentType(key, contentType) {
  const expected = key.endsWith('.m4a') ? 'audio/mp4' : 'audio/webm';
  const normalized = String(contentType || expected).split(';', 1)[0].trim().toLowerCase();
  if (!ALLOWED_MIME_TYPES.includes(normalized) || normalized !== expected) {
    throw storageError(400, 'Voice note content type does not match its file type');
  }
  return normalized;
}

function localPath(key) {
  checkedKey(key, localKeyPattern);
  const file = path.resolve(root, key.slice('local/'.length));
  if (!file.startsWith(`${path.resolve(root)}${path.sep}`)) throw storageError(400, 'Invalid voice note storage key');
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

function remoteUrl(base, key) {
  checkedKey(key, remoteKeyPattern);
  const objectKey = key.slice('supabase/'.length).split('/').map(encodeURIComponent).join('/');
  return `${base}/storage/v1/object/${BUCKET}/${objectKey}`;
}

function remoteHeaders(serviceKey) {
  return { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` };
}

const localBackend = {
  async put(key, bytes) {
    const file = localPath(key);
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o750 });
    await fs.promises.writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
  },
  async get(key) {
    const bytes = await fs.promises.readFile(localPath(key));
    if (bytes.length > MAX_BYTES) throw storageError(502, 'Stored voice note exceeds the allowed size');
    return bytes;
  },
  async delete(key) {
    try { await fs.promises.unlink(localPath(key)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  },
  async health() {
    const result = await inspectLocalAvailability();
    return result.available
      ? { available: true, reason: null }
      : { available: false, reason: result.reason };
  },
};

const supabaseBackend = {
  async put(key, bytes, contentType) {
    checkedKey(key, remoteKeyPattern);
    const config = remoteConfig();
    if (!config) throw storageError(503, 'Private voice note storage is not configured');
    const response = await fetch(remoteUrl(config.base, key), {
      method: 'POST',
      headers: {
        ...remoteHeaders(config.serviceKey),
        'Content-Type': contentType,
        'Cache-Control': 'no-store',
        'x-upsert': 'false',
      },
      body: bytes,
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw storageError(502, 'Could not store private voice note');
  },
  async get(key) {
    checkedKey(key, remoteKeyPattern);
    const config = remoteConfig();
    if (!config) throw storageError(503, 'Private voice note storage is not configured');
    const response = await fetch(remoteUrl(config.base, key), {
      headers: remoteHeaders(config.serviceKey),
      signal: AbortSignal.timeout(10000),
    });
    if (response.status === 404) throw storageError(404, 'Voice note not found');
    if (!response.ok) throw storageError(502, 'Could not load private voice note');
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length || bytes.length > MAX_BYTES) throw storageError(502, 'Stored voice note has an invalid size');
    return bytes;
  },
  async delete(key) {
    checkedKey(key, remoteKeyPattern);
    const config = remoteConfig();
    if (!config) throw storageError(503, 'Private voice note storage is not configured');
    const objectKey = key.slice('supabase/'.length);
    const response = await fetch(`${config.base}/storage/v1/object/${BUCKET}`, {
      method: 'DELETE',
      headers: { ...remoteHeaders(config.serviceKey), 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefixes: [objectKey] }),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw storageError(502, 'Could not remove private voice note');
  },
  async health() {
    const config = remoteConfig();
    if (!config) return { available: false, reason: 'storage_not_durable', detail: 'storage_not_configured' };
    try {
      const response = await fetch(`${config.base}/storage/v1/bucket/${BUCKET}`, {
        headers: remoteHeaders(config.serviceKey),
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
    if (!ALLOWED_MIME_TYPES.includes(contentType)) {
      throw storageError(415, 'Voice note content type is not allowed by the private bucket');
    }
    testObjects.set(key, Buffer.from(bytes));
  },
  async get(key) {
    const bytes = testObjects.get(key);
    if (!bytes) throw storageError(404, 'Voice note not found');
    return Buffer.from(bytes);
  },
  async delete(key) {
    testObjects.delete(key);
  },
  async health() {
    if (process.env.ECMS_TEST_VOICE_HEALTH_FAIL === '1') {
      return { available: false, reason: 'storage_unavailable', detail: 'storage_health_failed' };
    }
    return { available: true, reason: null };
  },
};

function selectedBackend() {
  if (process.env.NODE_ENV === 'test' && process.env.ECMS_TEST_VOICE_STORAGE === 'memory') {
    return { backend: testBackend || memoryTestBackend, name: 'supabase' };
  }
  const hasSupabaseConfig = Boolean(process.env.SUPABASE_URL || process.env.SUPABASE_SERVICE_ROLE_KEY);
  if (process.env.VERCEL || hasSupabaseConfig) return { backend: supabaseBackend, name: 'supabase' };
  return { backend: localBackend, name: 'local' };
}

async function inspectAvailability() {
  const selected = selectedBackend();
  const config = selected.name === 'supabase' ? remoteConfig() : null;
  const cacheKey = `${selected.name}:${process.env.VERCEL ? 'vercel' : 'persistent'}:${config ? config.base : 'unconfigured'}:${process.env.ECMS_TEST_VOICE_HEALTH_FAIL || ''}`;
  if (healthCache && healthCache.key === cacheKey && Date.now() - healthCache.checkedAt < HEALTH_CACHE_MS) return healthCache.result;
  let result;
  if (selected.name === 'local' && process.env.VERCEL) {
    result = { available: false, reason: 'storage_not_durable', detail: null };
  } else {
    try {
      result = await selected.backend.health();
    } catch {
      result = { available: false, reason: 'storage_unavailable', detail: 'storage_health_failed' };
    }
  }
  healthCache = { checkedAt: Date.now(), key: cacheKey, result };
  return result;
}

function createKey(voiceId, extension) {
  const ext = extension === 'm4a' ? 'm4a' : 'webm';
  const selected = selectedBackend();
  return `${selected.name}/${voiceId}.${ext}`;
}

async function put(key, bytes, contentType) {
  const selected = selectedBackend();
  checkedKey(key, selected.name === 'local' ? localKeyPattern : remoteKeyPattern);
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_BYTES) {
    throw storageError(413, 'Voice note must be 2 MB or smaller');
  }
  const normalizedContentType = normalizeContentType(key, contentType);
  await selected.backend.put(key, bytes, normalizedContentType);
}

async function get(key) {
  const selected = selectedBackend();
  const backend = key.startsWith('local/') ? localBackend
    : key.startsWith('supabase/') ? selected.name === 'supabase' ? selected.backend : supabaseBackend
      : null;
  if (!backend) throw storageError(400, 'Invalid voice note storage key');
  return backend.get(key);
}

async function remove(key) {
  const selected = selectedBackend();
  const backend = key.startsWith('local/') ? localBackend
    : key.startsWith('supabase/') ? selected.name === 'supabase' ? selected.backend : supabaseBackend
      : null;
  if (!backend) throw storageError(400, 'Invalid voice note storage key');
  await backend.delete(key);
}

function resetHealthCache() {
  healthCache = null;
}

function injectBackendForTests(backend) {
  if (process.env.NODE_ENV !== 'test' || process.env.ECMS_TEST_VOICE_STORAGE !== 'memory') {
    throw new Error('Voice storage test backend injection is available only in explicitly enabled tests');
  }
  if (backend !== null && (!backend || ['put', 'get', 'delete', 'health'].some((method) => typeof backend[method] !== 'function'))) {
    throw new TypeError('Voice storage test backend must implement put, get, delete, and health');
  }
  testBackend = backend;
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
