'use strict';

const assert = require('node:assert/strict');
const {
  LEGACY_SESSION_KEY,
  createSessionSnapshotManager,
  tokenUserId,
} = require('../public/session-snapshot');
const {
  createMemoryAdapter,
  createVaultStore,
} = require('../public/vault-store');
const cryptoApi = require('../public/vault-crypto');

const PIN = '582941';
const USER_ID = '7';
const DEVICE_ID = 'device-7';
const SNAPSHOT = {
  user: { id: 7, full_name: 'Test User', role: 'staff', department_id: 3 },
  depts: [{ id: 3, code: 'TECH', name: 'Technical', name_ur: 'ٹیکنیکل', icon: '🔧' }],
  deptId: 3,
  savedAt: '2026-01-01T00:00:00.000Z',
};

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return values.has(key) ? values.get(key) : null;
    },
    setItem(key, value) {
      values.set(key, String(value));
    },
    removeItem(key) {
      values.delete(key);
    },
    snapshot() {
      return Object.fromEntries(values);
    },
  };
}

async function run() {
  {
    const storage = memoryStorage();
    const manager = createSessionSnapshotManager({
      enabled: false,
      storage,
      deviceStorage: memoryStorage(),
      vaultStore: null,
    });
    assert.equal(manager.enabled, false);
    assert.deepEqual(await manager.save({ userId: USER_ID, snapshot: SNAPSHOT }), { status: 'legacy' });
    assert.deepEqual(await manager.restore({ userId: USER_ID }), SNAPSHOT);
    await manager.clear({ userId: USER_ID });
    assert.equal(storage.getItem(LEGACY_SESSION_KEY), null);
  }

  {
    const adapter = createMemoryAdapter();
    const store = createVaultStore({ adapter, cryptoApi, now: () => 1_800_000_000_000 });
    const storage = memoryStorage({ [LEGACY_SESSION_KEY]: JSON.stringify({ stale: true }) });
    const manager = createSessionSnapshotManager({
      enabled: true,
      storage,
      deviceStorage: memoryStorage(),
      deviceId: DEVICE_ID,
      vaultStore: store,
    });
    await store.enroll({ pin: PIN, userId: USER_ID, deviceId: DEVICE_ID });
    assert.deepEqual(await manager.save({ userId: USER_ID, snapshot: SNAPSHOT }), { status: 'unavailable' });
    assert.equal(storage.getItem(LEGACY_SESSION_KEY), null);
    await store.unlock({ pin: PIN, userId: USER_ID, deviceId: DEVICE_ID });
    assert.deepEqual(await manager.save({ userId: USER_ID, snapshot: SNAPSHOT }), { status: 'vault' });
    assert.equal(storage.getItem(LEGACY_SESSION_KEY), null);
    assert.deepEqual(await manager.restore({ userId: USER_ID }), SNAPSHOT);
    assert.equal(JSON.stringify(await store.getSnapshot()).includes('eyJ'), false);
    assert.equal(JSON.stringify(await store.getSnapshot()).includes(PIN), false);
    const storedSnapshot = JSON.stringify(await store.getSnapshot());
    assert.equal(storedSnapshot.includes('token'), false);
    assert.equal(storedSnapshot.includes('refresh'), false);

    storage.setItem(LEGACY_SESSION_KEY, JSON.stringify({ stale: true }));
    assert.deepEqual(await manager.restore({ userId: USER_ID }), SNAPSHOT);
    assert.equal(storage.getItem(LEGACY_SESSION_KEY), null);

    await store.lock();
    assert.equal(await manager.restore({ userId: USER_ID }), null);
    await manager.clear({ userId: USER_ID });
    await store.unlock({ pin: PIN, userId: USER_ID, deviceId: DEVICE_ID });
    assert.equal(await store.getSnapshot(), null);
  }

  {
    const storage = memoryStorage();
    const manager = createSessionSnapshotManager({
      enabled: true,
      storage,
      deviceStorage: memoryStorage(),
      deviceId: DEVICE_ID,
      vaultStore: null,
    });
    assert.equal(await manager.restore({ userId: USER_ID }), null);
    assert.deepEqual(await manager.save({ userId: USER_ID, snapshot: SNAPSHOT }), { status: 'unavailable' });
    assert.equal(storage.getItem(LEGACY_SESSION_KEY), null);
  }

  assert.equal(tokenUserId('header.payload.signature'), null);
  const payload = Buffer.from(JSON.stringify({ id: 7 })).toString('base64url');
  assert.equal(tokenUserId(`header.${payload}.signature`), '7');
  assert.equal(tokenUserId(`header.${Buffer.from(JSON.stringify({ id: 'x' })).toString('base64url')}.signature`), null);

  const logCalls = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  console.log = (...args) => logCalls.push(args);
  console.warn = (...args) => logCalls.push(args);
  console.error = (...args) => logCalls.push(args);
  try {
    const storage = memoryStorage();
    const manager = createSessionSnapshotManager({ enabled: false, storage, deviceStorage: memoryStorage() });
    await manager.save({ userId: USER_ID, snapshot: SNAPSHOT });
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
  }
  assert.deepEqual(logCalls, []);
}

module.exports = { run };

if (require.main === module) {
  run()
    .then(() => console.log('PASS session snapshot flag, vault, fallback, and cleanup tests'))
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}
