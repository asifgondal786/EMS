'use strict';

const assert = require('node:assert/strict');
const {
  createMemoryLegacyAdapter,
  migrateLegacyData,
} = require('../public/vault-migration');
const {
  createMemoryAdapter,
  createVaultStore,
} = require('../public/vault-store');
const cryptoApi = require('../public/vault-crypto');

const PIN = '582941';
const USER_A = 'user-a';
const DEVICE_A = 'device-a';

function legacyRecords(userId, count = 3) {
  const records = {};
  for (let index = 0; index < count; index += 1) {
    records[`mutation-${index}`] = {
      kind: 'mutation',
      userId,
      value: {
        idempotencyKey: `idempotency-${index}`,
        userId: Number(userId.slice(-1)) || 1,
        sequence: index + 1,
        createdAt: `2026-01-01T00:00:${String(index).padStart(2, '0')}.000Z`,
        body: `message-${index}`,
      },
    };
  }
  records['cache-channels'] = {
    kind: 'chat_cache',
    userId,
    value: {
      key: `${userId}:channels`,
      userId: Number(userId.slice(-1)) || 1,
      type: 'channels',
      channelId: null,
      value: [{ id: 1, name: 'General' }],
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  };
  return records;
}

function migrationOptions(legacyAdapter, vaultAdapter, overrides = {}) {
  return {
    enabled: true,
    pin: PIN,
    userId: USER_A,
    deviceId: DEVICE_A,
    retentionDays: 7,
    legacyAdapter,
    vaultAdapter,
    cryptoApi,
    vaultStoreApi: require('../public/vault-store'),
    ...overrides,
  };
}

async function run() {
  {
    const legacy = createMemoryLegacyAdapter(legacyRecords(USER_A));
    await assert.rejects(
      legacy.deleteUserRecords(USER_A, { userId: 'other-user', mutations: [], chatCache: [] }),
      /snapshot/i,
      'Legacy cleanup silently accepted a mismatched snapshot.',
    );
  }

  {
    const legacy = createMemoryLegacyAdapter(legacyRecords(USER_A));
    const vault = createMemoryAdapter();
    await migrateLegacyData(migrationOptions(legacy, vault));
    legacy.putRecord('mutation-after-enrollment', {
      kind: 'mutation',
      userId: USER_A,
      value: {
        idempotencyKey: 'idempotency-after-enrollment',
        userId: 1,
        sequence: 4,
        createdAt: '2026-01-01T00:00:04.000Z',
        body: 'second-migration-characterization',
      },
    });
    await assert.rejects(
      migrateLegacyData(migrationOptions(legacy, vault)),
      /Vault migration verification failed/,
      'Characterization: current vault is verified against only the original snapshot and does not append post-snapshot legacy data.',
    );
    const store = createVaultStore({ adapter: vault, cryptoApi });
    await store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A });
    const outbox = JSON.parse(new TextDecoder().decode(await store.getOutbox()));
    console.log('  VAULT-3 second migration outbox contains new record:', outbox.some((item) =>
      item.idempotencyKey === 'idempotency-after-enrollment'));
  }

  {
    const legacy = createMemoryLegacyAdapter(legacyRecords(USER_A));
    const vault = createMemoryAdapter();
    const result = await migrateLegacyData(migrationOptions(legacy, vault));
    assert.deepEqual(result, { status: 'completed', migratedMessages: 3, migratedCacheRecords: 1 });
    assert.deepEqual(Object.values(legacy.snapshotAll()).filter((record) => record.userId === USER_A), []);
    const store = createVaultStore({ adapter: vault, cryptoApi });
    assert.equal((await store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A })).status, 'vault_unlocked');
    const outbox = JSON.parse(new TextDecoder().decode(await store.getOutbox()));
    assert.deepEqual(outbox.map((item) => item.idempotencyKey), ['idempotency-0', 'idempotency-1', 'idempotency-2']);
    assert.deepEqual(outbox.map((item) => item.sequence), [1, 2, 3]);
    const rerun = await migrateLegacyData(migrationOptions(legacy, vault));
    assert.deepEqual(rerun, { status: 'completed', migratedMessages: 0, migratedCacheRecords: 0 });
  }

  {
    const legacy = createMemoryLegacyAdapter(legacyRecords(USER_A));
    const baseVault = createMemoryAdapter();
    let addedDuringMigration = false;
    const vault = {
      ...baseVault,
      async atomicWrite(entries, deletes) {
        if (!addedDuringMigration) {
          addedDuringMigration = true;
          legacy.putRecord('mutation-new', {
            kind: 'mutation',
            userId: USER_A,
            value: {
              idempotencyKey: 'idempotency-new',
              userId: 1,
              sequence: 4,
              createdAt: '2026-01-01T00:00:04.000Z',
              body: 'new-message-during-migration',
            },
          });
        }
        return baseVault.atomicWrite(entries, deletes);
      },
    };
    await migrateLegacyData(migrationOptions(legacy, vault));
    const remaining = legacy.snapshotAll();
    assert.equal(Object.values(remaining).some((record) =>
      record.kind === 'mutation' && record.value?.idempotencyKey === 'idempotency-new'), true,
    'Migration deleted a mutation created after snapshot.');
    const store = createVaultStore({ adapter: vault, cryptoApi });
    await store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A });
    const outbox = JSON.parse(new TextDecoder().decode(await store.getOutbox()));
    assert.equal(outbox.some((item) => item.idempotencyKey === 'idempotency-new'), false,
      'New post-snapshot mutation must remain in the legacy outbox, not migrate without a second pass.');
  }

  {
    const legacy = createMemoryLegacyAdapter(legacyRecords(USER_A));
    const vault = createMemoryAdapter();
    const before = legacy.snapshotAll();
    const result = await migrateLegacyData(migrationOptions(legacy, vault, { enabled: false }));
    assert.deepEqual(result, { status: 'disabled' });
    assert.deepEqual(legacy.snapshotAll(), before);
    assert.deepEqual(vault.snapshot(), {});
  }

  {
    const legacy = createMemoryLegacyAdapter(legacyRecords(USER_A));
    const baseVault = createMemoryAdapter();
    let writes = 0;
    const quotaVault = {
      ...baseVault,
      async atomicWrite(entries, deletes) {
        writes += 1;
        if (writes === 1) throw new Error('Quota exceeded');
        return baseVault.atomicWrite(entries, deletes);
      },
    };
    await assert.rejects(migrateLegacyData(migrationOptions(legacy, quotaVault)), /Quota exceeded/);
    assert.equal(Object.keys(baseVault.snapshot()).length, 0);
    assert.equal(Object.values(legacy.snapshotAll()).filter((record) => record.userId === USER_A).length, 4);
    assert.equal((await migrateLegacyData(migrationOptions(legacy, baseVault))).status, 'completed');
  }

  {
    const legacy = createMemoryLegacyAdapter(legacyRecords(USER_A));
    const vault = createMemoryAdapter();
    const failingLegacy = {
      ...legacy,
      async snapshot() {
        throw new Error('Simulated snapshot crash');
      },
    };
    await assert.rejects(migrateLegacyData(migrationOptions(failingLegacy, vault)), /Simulated snapshot crash/);
    assert.equal(Object.values(legacy.snapshotAll()).filter((record) => record.userId === USER_A).length, 4);
    assert.deepEqual(vault.snapshot(), {});
  }

  {
    const legacy = createMemoryLegacyAdapter(legacyRecords(USER_A));
    const baseVault = createMemoryAdapter();
    let writes = 0;
    const crashVault = {
      ...baseVault,
      async atomicWrite(entries, deletes) {
        writes += 1;
        if (writes === 2) throw new Error('Simulated crash before active commit');
        return baseVault.atomicWrite(entries, deletes);
      },
    };
    await assert.rejects(migrateLegacyData(migrationOptions(legacy, crashVault)), /Simulated crash/);
    assert.equal(Object.values(legacy.snapshotAll()).filter((record) => record.userId === USER_A).length, 4);
    assert.equal((await migrateLegacyData(migrationOptions(legacy, baseVault))).status, 'completed');
  }

  {
    const legacy = createMemoryLegacyAdapter(legacyRecords(USER_A));
    const vault = createMemoryAdapter();
    const crashingLegacy = {
      ...legacy,
      async deleteUserRecords(userId, snapshot) {
        await legacy.deleteUserRecords(userId, snapshot);
        throw new Error('Simulated tab close after cleanup');
      },
    };
    await assert.rejects(migrateLegacyData(migrationOptions(crashingLegacy, vault)), /Simulated tab close after cleanup/);
    assert.equal(Object.values(legacy.snapshotAll()).filter((record) => record.userId === USER_A).length, 0);
    assert.equal((await migrateLegacyData(migrationOptions(legacy, vault))).status, 'completed');
  }

  {
    const legacy = createMemoryLegacyAdapter(legacyRecords(USER_A));
    const vault = createMemoryAdapter();
    const failingCrypto = {
      ...cryptoApi,
      async createVault(pin, bindings) {
        const context = await cryptoApi.createVault(pin, bindings);
        return {
          ...context,
          async decryptRecord() {
            throw new Error('Simulated verification crash');
          },
        };
      },
    };
    await assert.rejects(migrateLegacyData(migrationOptions(legacy, vault, { cryptoApi: failingCrypto })), /Vault migration verification failed/);
    assert.equal(Object.values(legacy.snapshotAll()).filter((record) => record.userId === USER_A).length, 4);
    assert.equal((await migrateLegacyData(migrationOptions(legacy, vault))).status, 'completed');
  }

  {
    const legacy = createMemoryLegacyAdapter(legacyRecords(USER_A));
    const baseVault = createMemoryAdapter();
    const failingLegacy = {
      ...legacy,
      async deleteUserRecords() {
        throw new Error('Simulated cleanup crash');
      },
    };
    await assert.rejects(migrateLegacyData(migrationOptions(failingLegacy, baseVault)), /Simulated cleanup crash/);
    assert.equal(Object.values(legacy.snapshotAll()).filter((record) => record.userId === USER_A).length, 4);
    assert.equal((await migrateLegacyData(migrationOptions(legacy, baseVault))).status, 'completed');
  }

  {
    const records = {
      ...legacyRecords(USER_A),
      ...legacyRecords('user-b'),
    };
    const legacy = createMemoryLegacyAdapter(records);
    const vault = createMemoryAdapter();
    await migrateLegacyData(migrationOptions(legacy, vault));
    assert.equal(Object.values(legacy.snapshotAll()).filter((record) => record.userId === USER_A).length, 0);
    assert.equal(Object.values(legacy.snapshotAll()).filter((record) => record.userId === 'user-b').length, 4);
    const store = createVaultStore({ adapter: vault, cryptoApi });
    assert.equal((await store.getStatus({ userId: 'user-b', deviceId: 'device-b' })).status, 'vault_disabled');
  }

  {
    const count = 1001;
    const legacy = createMemoryLegacyAdapter(legacyRecords(USER_A, count));
    const vault = createMemoryAdapter();
    const startedAt = performance.now();
    const result = await migrateLegacyData(migrationOptions(legacy, vault));
    const elapsedMs = performance.now() - startedAt;
    assert.equal(result.migratedMessages, count);
    assert.equal(result.migratedCacheRecords, 1);
    assert.ok(elapsedMs < 20_000, `1001-record migration took ${elapsedMs.toFixed(0)} ms`);
    console.log(`  VAULT-3 1001-record migration: ${elapsedMs.toFixed(0)} ms`);
  }

  {
    const legacy = createMemoryLegacyAdapter(legacyRecords(USER_A));
    const vault = createMemoryAdapter();
    await migrateLegacyData(migrationOptions(legacy, vault));
    const active = await vault.get(`vault-active:${USER_A}:${DEVICE_A}`);
    const prefix = `vault:${USER_A}:${DEVICE_A}:${active.generation}:`;
    const outbox = await vault.get(`${prefix}outbox`);
    await vault.put(`${prefix}outbox`, { ...outbox, ciphertext: 'tampered' });
    const source = createMemoryLegacyAdapter(legacyRecords(USER_A));
    await assert.rejects(migrateLegacyData(migrationOptions(source, vault)), /Vault migration verification failed/);
    assert.equal(Object.values(source.snapshotAll()).filter((record) => record.userId === USER_A).length, 4);
  }

  const logCalls = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  console.log = (...args) => logCalls.push(args);
  console.warn = (...args) => logCalls.push(args);
  console.error = (...args) => logCalls.push(args);
  try {
    const legacy = createMemoryLegacyAdapter(legacyRecords(USER_A));
    const vault = createMemoryAdapter();
    await migrateLegacyData(migrationOptions(legacy, vault));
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
    .then(() => console.log('PASS vault migration state, crash, quota, isolation, and large-outbox tests'))
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}
