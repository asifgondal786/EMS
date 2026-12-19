'use strict';

const VAULT_MIGRATION_ENABLED = false;
const MIGRATION_FORMAT_VERSION = 1;
const migrationTextEncoder = new TextEncoder();

function cloneMigrationValue(value) {
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}

function assertMigrationString(value, name) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${name} is required`);
}

function canonicalize(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function encodeMigrationValue(value) {
  return migrationTextEncoder.encode(canonicalize(value));
}

function migrationToBase64Url(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function migrationDigestBytes(bytes) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return migrationToBase64Url(new Uint8Array(digest));
}

function orderMutations(items) {
  return [...items].sort((a, b) => {
    const aSequence = Number(a.sequence);
    const bSequence = Number(b.sequence);
    if (Number.isFinite(aSequence) && Number.isFinite(bSequence) && aSequence !== bSequence) return aSequence - bSequence;
    return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
  });
}

function validateLegacyAdapter(adapter) {
  for (const method of ['snapshot', 'deleteUserRecords']) {
    if (!adapter || typeof adapter[method] !== 'function') {
      throw new TypeError(`Legacy adapter must implement ${method}`);
    }
  }
}

function createMemoryLegacyAdapter(initial = {}) {
  const records = new Map(Object.entries(cloneMigrationValue(initial)));
  return {
    async snapshot(userId) {
      const mutations = [...records.values()]
        .filter((record) => record.kind === 'mutation' && String(record.userId) === String(userId))
        .map((record) => cloneMigrationValue(record.value));
      const chatCache = [...records.values()]
        .filter((record) => record.kind === 'chat_cache' && String(record.userId) === String(userId))
        .map((record) => cloneMigrationValue(record.value));
      return {
        formatVersion: MIGRATION_FORMAT_VERSION,
        userId,
        mutations: orderMutations(mutations),
        chatCache,
      };
    },
    putRecord(key, record) {
      records.set(key, cloneMigrationValue(record));
    },
    async deleteUserRecords(userId, snapshot) {
      if (!snapshot || String(snapshot.userId) !== String(userId)
        || !Array.isArray(snapshot.mutations) || !Array.isArray(snapshot.chatCache)) {
        throw new TypeError('A matching migration snapshot is required');
      }
      const mutationKeys = new Set(snapshot.mutations.map((record) => record.idempotencyKey));
      const chatKeys = new Set(snapshot.chatCache.map((record) => record.key));
      for (const [key, record] of [...records]) {
        if (String(record.userId) !== String(userId)) continue;
        if (record.kind === 'mutation'
          && mutationKeys.has(record.value.idempotencyKey)
          && snapshot.mutations.some((candidate) => candidate.idempotencyKey === record.value.idempotencyKey
            && canonicalize(candidate) === canonicalize(record.value))) records.delete(key);
        if (record.kind === 'chat_cache'
          && chatKeys.has(record.value.key)
          && snapshot.chatCache.some((candidate) => candidate.key === record.value.key
            && canonicalize(candidate) === canonicalize(record.value))) records.delete(key);
      }
    },
    snapshotAll() {
      return Object.fromEntries([...records.entries()].map(([key, value]) => [key, cloneMigrationValue(value)]));
    },
  };
}

function createLegacyIndexedDbAdapter(databaseName = 'ecms-offline') {
  if (typeof indexedDB === 'undefined') throw new Error('IndexedDB is unavailable');
  const MUTATIONS = 'mutations';
  const CHAT_CACHE = 'chat_cache';
  let opening;

  function open() {
    if (!opening) {
      opening = new Promise((resolve, reject) => {
        const request = indexedDB.open(databaseName, 2);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(MUTATIONS)) db.createObjectStore(MUTATIONS, { keyPath: 'idempotencyKey' });
          if (!db.objectStoreNames.contains(CHAT_CACHE)) db.createObjectStore(CHAT_CACHE, { keyPath: 'key' });
        };
        request.onsuccess = () => {
          request.result.onversionchange = () => request.result.close();
          resolve(request.result);
        };
        request.onerror = () => reject(request.error || new Error('Legacy offline storage could not be opened'));
      });
    }
    return opening;
  }

  return {
    async snapshot(userId) {
      const db = await open();
      return new Promise((resolve, reject) => {
        const transaction = db.transaction([MUTATIONS, CHAT_CACHE], 'readonly');
        const mutationRequest = transaction.objectStore(MUTATIONS).getAll();
        const cacheRequest = transaction.objectStore(CHAT_CACHE).getAll();
        let mutations;
        let chatCache;
        mutationRequest.onsuccess = () => { mutations = mutationRequest.result.map(cloneMigrationValue); };
        cacheRequest.onsuccess = () => { chatCache = cacheRequest.result.map(cloneMigrationValue); };
        transaction.oncomplete = () => resolve({
          formatVersion: MIGRATION_FORMAT_VERSION,
          userId,
          mutations: orderMutations(mutations.filter((record) => String(record.userId) === String(userId))),
          chatCache: chatCache.filter((record) => String(record.userId) === String(userId)),
        });
        transaction.onerror = () => reject(transaction.error || new Error('Legacy offline storage read failed'));
        transaction.onabort = () => reject(transaction.error || new Error('Legacy offline storage read was interrupted'));
      });
    },
    async deleteUserRecords(userId, snapshot) {
      if (!snapshot || String(snapshot.userId) !== String(userId)
        || !Array.isArray(snapshot.mutations) || !Array.isArray(snapshot.chatCache)) {
        throw new TypeError('A matching migration snapshot is required');
      }
      const mutations = new Map(snapshot.mutations.map((record) =>
        [record.idempotencyKey, canonicalize(record)]));
      const cache = new Map(snapshot.chatCache.map((record) =>
        [record.key, canonicalize(record)]));
      const db = await open();
      return new Promise((resolve, reject) => {
        const transaction = db.transaction([MUTATIONS, CHAT_CACHE], 'readwrite');
        const mutationStore = transaction.objectStore(MUTATIONS);
        const cacheStore = transaction.objectStore(CHAT_CACHE);
        const mutationRecords = mutationStore.getAll();
        mutationRecords.onsuccess = () => mutationRecords.result
          .filter((record) => String(record.userId) === String(userId)
            && mutations.get(record.idempotencyKey) === canonicalize(record))
          .forEach((record) => mutationStore.delete(record.idempotencyKey));
        const cacheRecords = cacheStore.getAll();
        cacheRecords.onsuccess = () => cacheRecords.result
          .filter((record) => String(record.userId) === String(userId)
            && cache.get(record.key) === canonicalize(record))
          .forEach((record) => cacheStore.delete(record.key));
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error || new Error('Legacy offline records could not be deleted'));
        transaction.onabort = () => reject(transaction.error || new Error('Legacy offline cleanup was interrupted'));
      });
    },
  };
}

async function buildVerification(snapshot) {
  const cacheHashes = {};
  for (const record of snapshot.chatCache) {
    if (Object.prototype.hasOwnProperty.call(cacheHashes, record.key)) {
      throw new TypeError('Legacy cache keys must be unique');
    }
    cacheHashes[record.key] = await migrationDigestBytes(encodeMigrationValue(record));
  }
  return {
    outboxHash: await migrationDigestBytes(encodeMigrationValue(snapshot.mutations)),
    cacheCount: snapshot.chatCache.length,
    cacheHashes,
  };
}

async function migrateLegacyData(options = {}) {
  const enabled = options.enabled === undefined ? VAULT_MIGRATION_ENABLED : options.enabled;
  if (enabled !== true) return { status: 'disabled' };
  const legacyAdapter = options.legacyAdapter;
  const vaultAdapter = options.vaultAdapter;
  const cryptoApi = options.cryptoApi || globalThis.EMSVaultCrypto;
  const vaultStoreApi = options.vaultStoreApi || globalThis.EMSVaultStore;
  assertMigrationString(options.userId, 'User ID');
  assertMigrationString(options.deviceId, 'Device ID');
  assertMigrationString(options.pin, 'PIN');
  validateLegacyAdapter(legacyAdapter);
  if (!vaultAdapter || !vaultStoreApi || typeof vaultStoreApi.createVaultStore !== 'function') {
    throw new TypeError('Vault storage is required');
  }

  const snapshot = await legacyAdapter.snapshot(options.userId);
  if (snapshot.formatVersion !== MIGRATION_FORMAT_VERSION
    || String(snapshot.userId) !== String(options.userId)
    || !Array.isArray(snapshot.mutations)
    || !Array.isArray(snapshot.chatCache)) {
    throw new Error('Legacy offline snapshot is invalid');
  }
  const verification = await buildVerification(snapshot);
  const store = vaultStoreApi.createVaultStore({ adapter: vaultAdapter, cryptoApi });
  let status = await store.getStatus({ userId: options.userId, deviceId: options.deviceId });
  if (status.status !== 'vault_disabled'
    && snapshot.mutations.length === 0
    && snapshot.chatCache.length === 0) {
    return { status: 'completed', migratedMessages: 0, migratedCacheRecords: 0 };
  }
  if (status.status === 'vault_disabled') {
    await store.enroll({
      pin: options.pin,
      userId: options.userId,
      deviceId: options.deviceId,
      retentionDays: options.retentionDays,
      outbox: encodeMigrationValue(snapshot.mutations),
      cacheRecords: snapshot.chatCache.map((record) => ({ key: record.key, bytes: encodeMigrationValue(record) })),
      verification,
    });
  } else {
    await store.verifySnapshot({
      pin: options.pin,
      userId: options.userId,
      deviceId: options.deviceId,
      verification,
    });
  }

  await legacyAdapter.deleteUserRecords(options.userId, snapshot);
  return { status: 'completed', migratedMessages: snapshot.mutations.length, migratedCacheRecords: snapshot.chatCache.length };
}

const vaultMigrationApi = Object.freeze({
  VAULT_MIGRATION_ENABLED,
  MIGRATION_FORMAT_VERSION,
  createMemoryLegacyAdapter,
  createLegacyIndexedDbAdapter,
  migrateLegacyData,
});

if (typeof module !== 'undefined' && module.exports) {
  module.exports = vaultMigrationApi;
} else {
  globalThis.EMSVaultMigration = vaultMigrationApi;
}
