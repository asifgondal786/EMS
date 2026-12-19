'use strict';

const STORE_FORMAT_VERSION = 1;
const CLOCK_ROLLBACK_TOLERANCE_MS = 5 * 60 * 1000;
const LOCKOUT_MS = 10 * 60 * 1000;
const MAX_FAILED_ATTEMPTS = 6;
const DEFAULT_RETENTION_DAYS = 7;
const storeTextEncoder = new TextEncoder();

function clone(value) {
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}

function assertString(value, name) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${name} is required`);
}

function assertExactKeys(value, expected, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${name} is invalid`);
  const actual = Object.keys(value).sort();
  const keys = [...expected].sort();
  if (actual.length !== keys.length || actual.some((key, index) => key !== keys[index])) {
    throw new TypeError(`${name} has an invalid shape`);
  }
}

function toBase64Url(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(value, name) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    throw new TypeError(`${name} is invalid`);
  }
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
  let binary;
  try {
    binary = atob(padded);
  } catch {
    throw new TypeError(`${name} is invalid`);
  }
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (toBase64Url(bytes) !== value) throw new TypeError(`${name} is invalid`);
  return bytes;
}

function activeKey(userId, deviceId) {
  return `vault-active:${encodeURIComponent(userId)}:${encodeURIComponent(deviceId)}`;
}

function generationPrefix(userId, deviceId, generation) {
  return `vault:${encodeURIComponent(userId)}:${encodeURIComponent(deviceId)}:${encodeURIComponent(generation)}:`;
}

function randomId() {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return toBase64Url(bytes);
}

function normalizeNow(value) {
  const milliseconds = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(milliseconds)) throw new TypeError('A valid timestamp is required');
  return milliseconds;
}

function validateRetentionDays(value) {
  if (!Number.isInteger(value) || value < 1 || value > 7) {
    throw new TypeError('Retention days must be an integer from 1 to 7');
  }
}

function normalizeBytes(value, name) {
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
  }
  throw new TypeError(`${name} must be a byte buffer`);
}

function cacheRecordKey(key) {
  assertString(key, 'Cache record key');
  return `cache:${toBase64Url(storeTextEncoder.encode(key))}`;
}

async function digestBytes(bytes) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', normalizeBytes(bytes, 'Digest input'));
  return toBase64Url(new Uint8Array(digest));
}

function validateAdapter(adapter) {
  for (const method of ['get', 'put', 'delete', 'list', 'atomicWrite', 'atomicDelete']) {
    if (!adapter || typeof adapter[method] !== 'function') {
      throw new TypeError(`Storage adapter must implement ${method}`);
    }
  }
}

function createMemoryAdapter(initial = {}) {
  const records = new Map(Object.entries(clone(initial)));
  return {
    async get(key) {
      return records.has(key) ? clone(records.get(key)) : null;
    },
    async put(key, value) {
      records.set(key, clone(value));
    },
    async delete(key) {
      records.delete(key);
    },
    async list(prefix) {
      return [...records.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ key, value: clone(value) }));
    },
    async atomicWrite(entries, deletes = []) {
      const next = new Map(records);
      for (const entry of entries) next.set(entry.key, clone(entry.value));
      for (const key of deletes) next.delete(key);
      records.clear();
      for (const [key, value] of next) records.set(key, value);
    },
    async atomicDelete(keys) {
      for (const key of keys) records.delete(key);
    },
    snapshot() {
      return Object.fromEntries([...records.entries()].map(([key, value]) => [key, clone(value)]));
    },
  };
}

function createIndexedDbAdapter(databaseName = 'ecms-vault') {
  if (typeof indexedDB === 'undefined') throw new Error('IndexedDB is unavailable');
  const STORE = 'records';
  let opening;

  function open() {
    if (!opening) {
      opening = new Promise((resolve, reject) => {
        const request = indexedDB.open(databaseName, 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'key' });
        };
        request.onsuccess = () => {
          request.result.onversionchange = () => request.result.close();
          resolve(request.result);
        };
        request.onerror = () => reject(request.error || new Error('Vault storage could not be opened'));
      });
    }
    return opening;
  }

  async function run(mode, action) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE, mode);
      let result;
      try {
        result = action(transaction.objectStore(STORE));
      } catch (error) {
        reject(error);
        return;
      }
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = () => reject(transaction.error || new Error('Vault storage failed'));
      transaction.onabort = () => reject(transaction.error || new Error('Vault storage was interrupted'));
    });
  }

  return {
    get(key) {
      return run('readonly', (store) => {
        const request = store.get(key);
        return new Promise((resolve, reject) => {
          request.onsuccess = () => resolve(request.result ? clone(request.result.value) : null);
          request.onerror = () => reject(request.error || new Error('Vault storage read failed'));
        });
      });
    },
    put(key, value) {
      return run('readwrite', (store) => store.put({ key, value: clone(value) }));
    },
    delete(key) {
      return run('readwrite', (store) => store.delete(key));
    },
    list(prefix) {
      return run('readonly', (store) => {
        const request = store.getAll();
        return new Promise((resolve, reject) => {
          request.onsuccess = () => resolve(request.result
            .filter((entry) => entry.key.startsWith(prefix))
            .map((entry) => ({ key: entry.key, value: clone(entry.value) })));
          request.onerror = () => reject(request.error || new Error('Vault storage list failed'));
        });
      });
    },
    atomicWrite(entries, deletes = []) {
      return run('readwrite', (store) => {
        for (const entry of entries) store.put({ key: entry.key, value: clone(entry.value) });
        for (const key of deletes) store.delete(key);
      });
    },
    atomicDelete(keys) {
      return run('readwrite', (store) => {
        for (const key of keys) store.delete(key);
      });
    },
    async clear() {
      const db = await open();
      return new Promise((resolve, reject) => {
        const transaction = db.transaction(STORE, 'readwrite');
        transaction.objectStore(STORE).clear();
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error || new Error('Vault storage clear failed'));
        transaction.onabort = () => reject(transaction.error || new Error('Vault storage clear was interrupted'));
      });
    },
  };
}

function journalPayload(journal) {
  return JSON.stringify({
    schemaVersion: journal.schemaVersion,
    phase: journal.phase,
    failedAttempts: journal.failedAttempts,
    lockUntil: journal.lockUntil,
    lastFailureAt: journal.lastFailureAt,
    nonce: journal.nonce,
  });
}

async function makeJournalKey(userId, deviceId, attemptSalt) {
  const material = storeTextEncoder.encode(`ECMS-Vault-attempt-journal:${userId}:${deviceId}:${attemptSalt}`);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', material);
  return globalThis.crypto.subtle.importKey('raw', digest, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function createJournal(userId, deviceId, attemptSalt) {
  const nonce = toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(16)));
  const journal = {
    schemaVersion: STORE_FORMAT_VERSION,
    phase: 'vault_locked',
    failedAttempts: 0,
    lockUntil: null,
    lastFailureAt: null,
    nonce,
  };
  const key = await makeJournalKey(userId, deviceId, attemptSalt);
  const signature = await globalThis.crypto.subtle.sign('HMAC', key, storeTextEncoder.encode(journalPayload(journal)));
  return { ...journal, tag: toBase64Url(new Uint8Array(signature)) };
}

async function signJournal(journal, userId, deviceId, attemptSalt) {
  assertExactKeys(journal, ['schemaVersion', 'phase', 'failedAttempts', 'lockUntil', 'lastFailureAt', 'nonce', 'tag'], 'Attempt journal');
  const key = await makeJournalKey(userId, deviceId, attemptSalt);
  const signature = await globalThis.crypto.subtle.sign('HMAC', key, storeTextEncoder.encode(journalPayload(journal)));
  return { ...journal, tag: toBase64Url(new Uint8Array(signature)) };
}

async function verifyJournal(journal, userId, deviceId, attemptSalt) {
  assertExactKeys(journal, ['schemaVersion', 'phase', 'failedAttempts', 'lockUntil', 'lastFailureAt', 'nonce', 'tag'], 'Attempt journal');
  if (journal.schemaVersion !== STORE_FORMAT_VERSION
    || !Number.isInteger(journal.failedAttempts)
    || journal.failedAttempts < 0
    || journal.failedAttempts > MAX_FAILED_ATTEMPTS
    || !['vault_locked', 'vault_unlocked', 'backoff_locked', 'retention_expired', 'clock_rollback'].includes(journal.phase)
    || (journal.lockUntil !== null && !Number.isFinite(journal.lockUntil))
    || (journal.lastFailureAt !== null && !Number.isFinite(journal.lastFailureAt))) {
    throw new Error('Vault integrity failure');
  }
  const key = await makeJournalKey(userId, deviceId, attemptSalt);
  const valid = await globalThis.crypto.subtle.verify(
    'HMAC',
    key,
    fromBase64Url(journal.tag, 'Attempt journal tag'),
    storeTextEncoder.encode(journalPayload(journal)),
  );
  if (!valid) throw new Error('Vault integrity failure');
  return journal;
}

function createVaultStore(options = {}) {
  const adapter = options.adapter || createIndexedDbAdapter();
  const cryptoApi = options.cryptoApi || globalThis.EMSVaultCrypto;
  const now = options.now || (() => Date.now());
  const injectedNow = typeof options.now === 'function';
  const injectedMonotonicNow = typeof options.monotonicNow === 'function';
  validateAdapter(adapter);
  if (!cryptoApi || typeof cryptoApi.createVault !== 'function' || typeof cryptoApi.unlockVault !== 'function') {
    throw new TypeError('A vault crypto API is required');
  }

  let current = null;
  const bindingLocks = new Map();
  const backoffMonotonic = new Map();

  function bindingKey(userId, deviceId) {
    return `${encodeURIComponent(userId)}:${encodeURIComponent(deviceId)}`;
  }

  async function serialize(userId, deviceId, action) {
    const key = bindingKey(userId, deviceId);
    const previous = bindingLocks.get(key) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    bindingLocks.set(key, gate);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (bindingLocks.get(key) === gate) bindingLocks.delete(key);
    }
  }

  function monotonicNow() {
    if (injectedMonotonicNow) return normalizeNow(options.monotonicNow());
    if (injectedNow) return normalizeNow(now());
    return typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : now();
  }

  function currentBindings() {
    if (!current) throw new Error('Vault is not enrolled');
    return { userId: current.userId, deviceId: current.deviceId };
  }

  function contextFor(userId, deviceId) {
    if (current && current.userId === userId && current.deviceId === deviceId) return current;
    return null;
  }

  async function load(userId, deviceId) {
    assertString(userId, 'User ID');
    assertString(deviceId, 'Device ID');
    const active = await adapter.get(activeKey(userId, deviceId));
    if (!active) return { status: 'vault_disabled' };
    assertExactKeys(active, ['formatVersion', 'generation', 'attemptSalt'], 'Active vault');
    if (active.formatVersion !== STORE_FORMAT_VERSION) throw new Error('Vault integrity failure');
    const prefix = generationPrefix(userId, deviceId, active.generation);
    const [metadata, state, journal, outbox] = await Promise.all([
      adapter.get(`${prefix}metadata`),
      adapter.get(`${prefix}state`),
      adapter.get(`${prefix}journal`),
      adapter.get(`${prefix}outbox`),
    ]);
    if (!metadata || !state || !journal || !outbox) throw new Error('Vault integrity failure');
    await verifyJournal(journal, userId, deviceId, active.attemptSalt);
    return { status: journal.phase, active, metadata, state, journal, outbox };
  }

  async function persistJournal(userId, deviceId, active, journal) {
    const signed = await signJournal(journal, userId, deviceId, active.attemptSalt);
    await adapter.atomicWrite([{ key: `${generationPrefix(userId, deviceId, active.generation)}journal`, value: signed }]);
    return signed;
  }

  async function persistState(userId, deviceId, active, context, state) {
    const encrypted = await context.encryptRecord('chat_cache', 'vault-state', storeTextEncoder.encode(JSON.stringify(state)));
    await adapter.atomicWrite([{ key: `${generationPrefix(userId, deviceId, active.generation)}state`, value: encrypted }]);
  }

  async function enrollImpl({
    pin,
    userId,
    deviceId,
    retentionDays = DEFAULT_RETENTION_DAYS,
    outbox = new Uint8Array(),
    cacheRecords = [],
    verification = null,
  }) {
    assertString(userId, 'User ID');
    assertString(deviceId, 'Device ID');
    validateRetentionDays(retentionDays);
    if (!Array.isArray(cacheRecords)) throw new TypeError('Cache records must be an array');
    const existing = await adapter.get(activeKey(userId, deviceId));
    if (existing) throw new Error('Vault is already enrolled');
    const cacheKeys = new Set();
    for (const record of cacheRecords) {
      assertExactKeys(record, ['key', 'bytes'], 'Cache record');
      assertString(record.key, 'Cache record key');
      if (cacheKeys.has(record.key)) throw new TypeError('Cache record keys must be unique');
      cacheKeys.add(record.key);
    }

    const created = await cryptoApi.createVault(pin, { deviceId, userId });
    const generation = randomId();
    const attemptSalt = toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(16)));
    const journal = await createJournal(userId, deviceId, attemptSalt);
    const prefix = generationPrefix(userId, deviceId, generation);
    const authenticatedAt = normalizeNow(now());
    const state = {
      schemaVersion: STORE_FORMAT_VERSION,
      lastAuthenticatedAt: authenticatedAt,
      lastObservedAt: authenticatedAt,
      expiresAt: authenticatedAt + retentionDays * 24 * 60 * 60 * 1000,
      retentionDays,
    };
    const encryptedState = await created.encryptRecord('chat_cache', 'vault-state', storeTextEncoder.encode(JSON.stringify(state)));
    const encryptedOutbox = await created.encryptRecord('mutations', 'vault-outbox', normalizeBytes(outbox, 'Outbox'));
    const encryptedCache = [];
    for (const record of cacheRecords) {
      encryptedCache.push({
        key: `${prefix}cache:${toBase64Url(storeTextEncoder.encode(record.key))}`,
        value: await created.encryptRecord('chat_cache', cacheRecordKey(record.key), normalizeBytes(record.bytes, 'Cache record')),
      });
    }
    const stagedEntries = [
      { key: `${prefix}metadata`, value: created.metadata },
      { key: `${prefix}state`, value: encryptedState },
      { key: `${prefix}journal`, value: journal },
      { key: `${prefix}outbox`, value: encryptedOutbox },
      ...encryptedCache,
    ];
    const incomplete = await adapter.list(prefix);
    if (incomplete.length) await adapter.atomicDelete(incomplete.map((entry) => entry.key));
    let activeCommitted = false;
    try {
      await adapter.atomicWrite(stagedEntries);
      const storedOutbox = await adapter.get(`${prefix}outbox`);
      const storedCache = await adapter.list(`${prefix}cache:`);
      if (!storedOutbox || storedCache.length !== encryptedCache.length) {
        throw new Error('Vault migration verification failed');
      }
      if (verification) {
        await verifySnapshotRecords({
          context: created,
          prefix,
          outbox: storedOutbox,
          cache: storedCache,
          verification,
        });
      }
      await adapter.atomicWrite([
        { key: activeKey(userId, deviceId), value: { formatVersion: STORE_FORMAT_VERSION, generation, attemptSalt } },
      ]);
      activeCommitted = true;
    } finally {
      if (!activeCommitted) {
        const staged = await adapter.list(prefix);
        if (staged.length) await adapter.atomicDelete(staged.map((entry) => entry.key));
      }
    }
    current = {
      userId,
      deviceId,
      active: { formatVersion: STORE_FORMAT_VERSION, generation, attemptSalt },
      context: null,
      journal,
    };
    return { status: 'vault_enrolled', userId, deviceId };
  }

  async function enroll(options) {
    assertString(options.userId, 'User ID');
    assertString(options.deviceId, 'Device ID');
    return serialize(options.userId, options.deviceId, () => enrollImpl(options));
  }

  async function verifySnapshotRecords({ context, prefix, outbox, cache, verification }) {
    assertExactKeys(verification, ['outboxHash', 'cacheCount', 'cacheHashes'], 'Snapshot verification');
    if (!Number.isInteger(verification.cacheCount) || verification.cacheCount < 0
      || !verification.cacheHashes || typeof verification.cacheHashes !== 'object'
      || Array.isArray(verification.cacheHashes)) {
      throw new TypeError('Snapshot verification is invalid');
    }
    if (cache.length !== verification.cacheCount
      || Object.keys(verification.cacheHashes).length !== verification.cacheCount) {
      throw new Error('Vault migration verification failed');
    }
    let decryptedOutbox;
    try {
      decryptedOutbox = await context.decryptRecord(outbox);
    } catch {
      throw new Error('Vault migration verification failed');
    }
    if (await digestBytes(decryptedOutbox) !== verification.outboxHash) {
      throw new Error('Vault migration verification failed');
    }
    for (const entry of cache) {
      const recordKey = entry.value.recordKey;
      const key = recordKey.slice('cache:'.length);
      const decodedKey = new TextDecoder().decode(fromBase64Url(key, 'Cache record key'));
      let decryptedCache;
      try {
        decryptedCache = await context.decryptRecord(entry.value);
      } catch {
        throw new Error('Vault migration verification failed');
      }
      if (!Object.prototype.hasOwnProperty.call(verification.cacheHashes, decodedKey)
        || await digestBytes(decryptedCache) !== verification.cacheHashes[decodedKey]) {
        throw new Error('Vault migration verification failed');
      }
    }
  }

  async function wipeRecords(userId, deviceId, reason) {
    const prefix = `vault:${encodeURIComponent(userId)}:${encodeURIComponent(deviceId)}:`;
    const keys = await adapter.list(prefix);
    await adapter.atomicDelete([
      ...keys.map((entry) => entry.key),
      activeKey(userId, deviceId),
    ]);
    backoffMonotonic.delete(bindingKey(userId, deviceId));
    if (current && current.userId === userId && current.deviceId === deviceId) current = null;
    return { status: 'wiped', reason };
  }

  async function recordFailure(loaded, timestamp) {
    const { userId, deviceId } = loaded;
    const failedAttempts = loaded.journal.failedAttempts + 1;
    let phase = ['retention_expired', 'clock_rollback'].includes(loaded.journal.phase)
      ? loaded.journal.phase
      : 'vault_locked';
    let lockUntil = null;
    if (failedAttempts >= MAX_FAILED_ATTEMPTS) {
      return wipeRecords(userId, deviceId, 'sixth_failed_attempt');
    }
    if (failedAttempts >= 3 && !['retention_expired', 'clock_rollback'].includes(loaded.journal.phase)) {
      phase = 'backoff_locked';
      lockUntil = timestamp + LOCKOUT_MS;
      backoffMonotonic.set(bindingKey(userId, deviceId), monotonicNow() + LOCKOUT_MS);
    }
    const next = await signJournal({
      ...loaded.journal,
      phase,
      failedAttempts,
      lockUntil,
      lastFailureAt: timestamp,
    }, userId, deviceId, loaded.active.attemptSalt);
    await adapter.atomicWrite([
      { key: `${generationPrefix(userId, deviceId, loaded.active.generation)}journal`, value: next },
    ]);
    loaded.journal = next;
    return {
      status: phase,
      failedAttempts,
      lockUntil,
      warning: failedAttempts === 5,
    };
  }

  async function checkBackoff({ loaded, userId, deviceId, timestamp }) {
    if (loaded.status !== 'backoff_locked' && loaded.journal.phase !== 'backoff_locked') {
      return { loaded };
    }
    if (Number.isFinite(loaded.journal.lastFailureAt)
      && timestamp + CLOCK_ROLLBACK_TOLERANCE_MS < loaded.journal.lastFailureAt) {
      const next = await persistJournal(userId, deviceId, loaded.active, {
        ...loaded.journal,
        phase: 'clock_rollback',
        lockUntil: null,
      });
      return { loaded: { ...loaded, status: 'clock_rollback', journal: next }, clockRollback: true };
    }
    const monoUntil = backoffMonotonic.get(bindingKey(userId, deviceId));
    if (loaded.journal.lockUntil > timestamp
      || (Number.isFinite(monoUntil) && monoUntil > monotonicNow())) {
      throw new Error('Vault is locked');
    }
    backoffMonotonic.delete(bindingKey(userId, deviceId));
    const next = await persistJournal(userId, deviceId, loaded.active, {
      ...loaded.journal,
      phase: 'vault_locked',
      lockUntil: null,
    });
    return { loaded: { ...loaded, status: 'vault_locked', journal: next } };
  }

  async function unlockImpl({ pin, userId, deviceId }) {
    assertString(userId, 'User ID');
    assertString(deviceId, 'Device ID');
    const existing = contextFor(userId, deviceId);
    if (existing && existing.context) return { status: 'vault_unlocked' };

    const loaded = await load(userId, deviceId);
    if (loaded.status === 'vault_disabled') throw new Error('Vault is not enrolled');
    const timestamp = normalizeNow(now());
    if (['retention_expired', 'clock_rollback'].includes(loaded.journal.phase)) {
      throw new Error('Vault requires online reauthentication');
    }
    const checked = await verifyPinAttempt({ pin, userId, deviceId, loaded, timestamp: normalizeNow(now()) });
    if (checked.status === 'pin_invalid' || checked.status === 'clock_rollback') return checked.status === 'pin_invalid'
      ? checked.failure
      : checked;
    const context = checked.context;

    let stateBytes;
    try {
      stateBytes = await context.decryptRecord(loaded.state);
    } catch {
      throw new Error('Vault integrity failure');
    }
    let state;
    try {
      state = JSON.parse(new TextDecoder().decode(stateBytes));
      assertExactKeys(state, ['schemaVersion', 'lastAuthenticatedAt', 'lastObservedAt', 'expiresAt', 'retentionDays'], 'Vault state');
      if (state.schemaVersion !== STORE_FORMAT_VERSION
        || !Number.isFinite(state.lastAuthenticatedAt)
        || !Number.isFinite(state.lastObservedAt)
        || !Number.isFinite(state.expiresAt)
        || !Number.isInteger(state.retentionDays)
        || state.retentionDays < 1
        || state.retentionDays > 7) {
        throw new Error('Vault integrity failure');
      }
    } catch {
      throw new Error('Vault integrity failure');
    }

    if (timestamp + CLOCK_ROLLBACK_TOLERANCE_MS < state.lastObservedAt) {
      const nextJournal = await persistJournal(userId, deviceId, loaded.active, {
        ...loaded.journal,
        phase: 'clock_rollback',
        failedAttempts: 0,
        lockUntil: null,
      });
      await persistState(userId, deviceId, loaded.active, context, { ...state, lastObservedAt: state.lastObservedAt });
      loaded.journal = nextJournal;
      return { status: 'clock_rollback' };
    }
    if (timestamp >= state.expiresAt) {
      const nextJournal = await persistJournal(userId, deviceId, loaded.active, {
        ...loaded.journal,
        phase: 'retention_expired',
        failedAttempts: 0,
        lockUntil: null,
      });
      await persistState(userId, deviceId, loaded.active, context, { ...state, lastObservedAt: timestamp });
      loaded.journal = nextJournal;
      return { status: 'retention_expired' };
    }

    const nextState = { ...state, lastObservedAt: timestamp };
    const nextJournal = await persistJournal(userId, deviceId, loaded.active, {
      ...loaded.journal,
      phase: 'vault_unlocked',
      failedAttempts: 0,
      lockUntil: null,
      lastFailureAt: null,
    });
    await persistState(userId, deviceId, loaded.active, context, nextState);
    current = {
      userId,
      deviceId,
      active: loaded.active,
      context,
      state: nextState,
      journal: nextJournal,
    };
    return { status: 'vault_unlocked' };
  }

  async function unlock(args) {
    return serialize(args.userId, args.deviceId, () => unlockImpl(args));
  }

  async function verifyPinAttempt(options) {
    const { pin, userId, deviceId } = options;
    let loaded = options.loaded || await load(userId, deviceId);
    const timestamp = options.timestamp || normalizeNow(now());
    if (loaded.status === 'vault_disabled') throw new Error('Vault is not enrolled');
    const backoff = await checkBackoff({ loaded, userId, deviceId, timestamp });
    if (backoff.clockRollback) return { status: 'clock_rollback', failedAttempts: backoff.loaded.journal.failedAttempts };
    loaded = backoff.loaded;
    try {
      const context = await cryptoApi.unlockVault(pin, loaded.metadata);
      return { status: 'pin_valid', context, loaded };
    } catch {
      const failure = await recordFailure({ ...loaded, userId, deviceId }, timestamp);
      return { status: 'pin_invalid', failure };
    }
  }

  async function requireUnlocked() {
    const bindings = currentBindings();
    if (!current.context) throw new Error('Vault is locked');
    const loaded = await load(bindings.userId, bindings.deviceId);
    if (loaded.journal.phase !== 'vault_unlocked') throw new Error('Vault is locked');
    return { ...bindings, active: loaded.active, context: current.context, state: current.state };
  }

  async function lockImpl() {
    const bindings = currentBindings();
    const loaded = await load(bindings.userId, bindings.deviceId);
    const journal = await persistJournal(bindings.userId, bindings.deviceId, loaded.active, {
      ...loaded.journal,
      phase: 'vault_locked',
      failedAttempts: 0,
      lockUntil: null,
      lastFailureAt: null,
    });
    current = { ...current, context: null, journal };
    return { status: 'vault_locked' };
  }

  async function lock() {
    const bindings = currentBindings();
    return serialize(bindings.userId, bindings.deviceId, () => lockImpl());
  }

  async function revalidateImpl({ pin, userId, deviceId, lastAuthenticatedAt }) {
    assertString(userId, 'User ID');
    assertString(deviceId, 'Device ID');
    const authenticatedAt = normalizeNow(lastAuthenticatedAt);
    const preCheckNow = normalizeNow(now());
    if (authenticatedAt > preCheckNow + CLOCK_ROLLBACK_TOLERANCE_MS) {
      const error = new Error('Device clock is more than 5 minutes behind. Correct the device clock and try again.');
      error.code = 'DEVICE_CLOCK_BEHIND';
      throw error;
    }
    let session;
    if (current && current.context) {
      session = await requireUnlocked();
      if (session.userId !== userId || session.deviceId !== deviceId) throw new Error('Vault is locked');
    } else {
      const loaded = await load(userId, deviceId);
      if (!['retention_expired', 'clock_rollback'].includes(loaded.status)) throw new Error('Vault is locked');
      const checked = await verifyPinAttempt({
        pin,
        userId,
        deviceId,
        loaded,
        timestamp: normalizeNow(now()),
      });
      if (checked.status === 'pin_invalid' || checked.status === 'clock_rollback') return checked.status === 'pin_invalid'
        ? checked.failure
        : checked;
      const context = checked.context;
      const stateBytes = await context.decryptRecord(loaded.state);
      let state;
      try {
        state = JSON.parse(new TextDecoder().decode(stateBytes));
        assertExactKeys(state, ['schemaVersion', 'lastAuthenticatedAt', 'lastObservedAt', 'expiresAt', 'retentionDays'], 'Vault state');
        if (state.schemaVersion !== STORE_FORMAT_VERSION
          || !Number.isFinite(state.lastAuthenticatedAt)
          || !Number.isFinite(state.lastObservedAt)
          || !Number.isFinite(state.expiresAt)
          || !Number.isInteger(state.retentionDays)
          || state.retentionDays < 1
          || state.retentionDays > 7) throw new Error('Vault integrity failure');
      } catch {
        throw new Error('Vault integrity failure');
      }
      session = { userId, deviceId, active: loaded.active, context, state };
    }
    const nowValue = normalizeNow(now());
    if (authenticatedAt > nowValue + CLOCK_ROLLBACK_TOLERANCE_MS
      || authenticatedAt < session.state.lastAuthenticatedAt) {
      if (authenticatedAt > nowValue + CLOCK_ROLLBACK_TOLERANCE_MS) {
        const error = new Error('Device clock is more than 5 minutes behind. Correct the device clock and try again.');
        error.code = 'DEVICE_CLOCK_BEHIND';
        throw error;
      }
      const error = new Error('lastAuthenticatedAt is out of range');
      error.code = 'LAST_AUTHENTICATED_AT_OUT_OF_RANGE';
      throw error;
    }
    const state = {
      ...session.state,
      lastAuthenticatedAt: authenticatedAt,
      lastObservedAt: normalizeNow(now()),
      expiresAt: authenticatedAt + session.state.retentionDays * 24 * 60 * 60 * 1000,
    };
    await persistState(session.userId, session.deviceId, session.active, session.context, state);
    current = { ...session, state, context: session.context, journal: session.journal };
    const journal = await persistJournal(session.userId, session.deviceId, session.active, {
      schemaVersion: STORE_FORMAT_VERSION,
      phase: 'vault_unlocked',
      failedAttempts: 0,
      lockUntil: null,
      lastFailureAt: null,
      nonce: toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(16))),
      tag: '',
    });
    current.state = state;
    current.context = session.context;
    current.journal = journal;
    return { status: 'vault_unlocked', expiresAt: state.expiresAt };
  }

  async function revalidate(args) {
    return serialize(args.userId, args.deviceId, () => revalidateImpl(args));
  }

  async function putOutboxImpl(bytes) {
    const session = await requireUnlocked();
    const encrypted = await session.context.encryptRecord('mutations', 'vault-outbox', normalizeBytes(bytes, 'Outbox'));
    await adapter.atomicWrite([
      { key: `${generationPrefix(session.userId, session.deviceId, session.active.generation)}outbox`, value: encrypted },
    ]);
  }

  async function getOutboxImpl() {
    const session = await requireUnlocked();
    const loaded = await load(session.userId, session.deviceId);
    return session.context.decryptRecord(loaded.outbox);
  }

  async function putOutbox(bytes) {
    const bindings = currentBindings();
    return serialize(bindings.userId, bindings.deviceId, () => putOutboxImpl(bytes));
  }

  async function getOutbox() {
    const bindings = currentBindings();
    return serialize(bindings.userId, bindings.deviceId, () => getOutboxImpl());
  }

  async function putSnapshot(snapshot) {
    const bindings = currentBindings();
    return serialize(bindings.userId, bindings.deviceId, async () => {
      const session = await requireUnlocked();
      const bytes = storeTextEncoder.encode(JSON.stringify(snapshot));
      const encrypted = await session.context.encryptRecord('chat_cache', 'session-snapshot', bytes);
      await adapter.atomicWrite([
        { key: `${generationPrefix(session.userId, session.deviceId, session.active.generation)}snapshot`, value: encrypted },
      ]);
    });
  }

  async function getSnapshot() {
    const bindings = currentBindings();
    return serialize(bindings.userId, bindings.deviceId, async () => {
      const session = await requireUnlocked();
      const loaded = await load(session.userId, session.deviceId);
      const key = `${generationPrefix(session.userId, session.deviceId, session.active.generation)}snapshot`;
      if (!loaded || !loaded.state) return null;
      const record = await adapter.get(key);
      if (!record) return null;
      let bytes;
      try {
        bytes = await session.context.decryptRecord(record);
      } catch {
        throw new Error('Vault snapshot integrity failure');
      }
      try {
        return JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        throw new Error('Vault snapshot integrity failure');
      }
    });
  }

  async function deleteSnapshot({ userId, deviceId }) {
    assertString(userId, 'User ID');
    assertString(deviceId, 'Device ID');
    return serialize(userId, deviceId, async () => {
      const active = await adapter.get(activeKey(userId, deviceId));
      if (!active) return;
      await adapter.delete(`${generationPrefix(userId, deviceId, active.generation)}snapshot`);
    });
  }

  async function verifySnapshotImpl({ pin, userId, deviceId, verification }) {
    assertString(userId, 'User ID');
    assertString(deviceId, 'Device ID');
    const loaded = await load(userId, deviceId);
    if (loaded.status === 'vault_disabled') throw new Error('Vault is not enrolled');
    let context;
    if (current && current.context && current.userId === userId && current.deviceId === deviceId) {
      context = current.context;
    } else {
      const checked = await verifyPinAttempt({
        pin,
        userId,
        deviceId,
        loaded,
        timestamp: normalizeNow(now()),
      });
      if (checked.status === 'pin_invalid') return checked.failure;
      if (checked.status === 'clock_rollback') return checked;
      context = checked.context;
    }
    const cacheEntries = await adapter.list(`${generationPrefix(userId, deviceId, loaded.active.generation)}cache:`);
    await verifySnapshotRecords({
      context,
      prefix: generationPrefix(userId, deviceId, loaded.active.generation),
      outbox: loaded.outbox,
      cache: cacheEntries,
      verification,
    });
    return { status: 'verified' };
  }

  async function verifySnapshot(args) {
    return serialize(args.userId, args.deviceId, () => verifySnapshotImpl(args));
  }

  async function wipe({ userId, deviceId, reason = 'explicit_wipe' }) {
    assertString(userId, 'User ID');
    assertString(deviceId, 'Device ID');
    return serialize(userId, deviceId, () => wipeRecords(userId, deviceId, reason));
  }

  async function replace({ userId, deviceId }) {
    return wipe({ userId, deviceId, reason: 'device_replaced' });
  }

  async function revoke({ userId, deviceId }) {
    return wipe({ userId, deviceId, reason: 'device_revoked' });
  }

  async function getStatus({ userId, deviceId }) {
    return serialize(userId, deviceId, async () => {
      const loaded = await load(userId, deviceId);
      if (loaded.status === 'vault_disabled') return loaded;
      if (loaded.status === 'vault_unlocked'
        && (!(current && current.context)
          || current.userId !== userId
          || current.deviceId !== deviceId)) {
        return {
          status: 'vault_locked',
          failedAttempts: loaded.journal.failedAttempts,
          lockUntil: loaded.journal.lockUntil,
          warning: loaded.journal.failedAttempts === 5,
        };
      }
      return {
        status: loaded.status,
        failedAttempts: loaded.journal.failedAttempts,
        lockUntil: loaded.journal.lockUntil,
        warning: loaded.journal.failedAttempts === 5,
      };
    });
  }

  return Object.freeze({
    enroll,
    unlock,
    lock,
    revalidate,
    putOutbox,
    getOutbox,
    putSnapshot,
    getSnapshot,
    deleteSnapshot,
    verifySnapshot,
    replace,
    revoke,
    wipe,
    getStatus,
  });
}

const vaultStoreApi = Object.freeze({
  STORE_FORMAT_VERSION,
  CLOCK_ROLLBACK_TOLERANCE_MS,
  createMemoryAdapter,
  createIndexedDbAdapter,
  createVaultStore,
});

if (typeof module !== 'undefined' && module.exports) {
  module.exports = vaultStoreApi;
} else {
  globalThis.EMSVaultStore = vaultStoreApi;
}
