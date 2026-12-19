'use strict';

const assert = require('node:assert/strict');
const {
  CLOCK_ROLLBACK_TOLERANCE_MS,
  createMemoryAdapter,
  createVaultStore,
} = require('../public/vault-store');
const cryptoApi = require('../public/vault-crypto');

const PIN = '582941';
const WRONG_PIN = '582942';
const USER_A = 'user-a';
const DEVICE_A = 'device-a';

function makeStore(adapter = createMemoryAdapter(), clock = { value: 1_800_000_000_000 }) {
  return {
    adapter,
    store: createVaultStore({ adapter, cryptoApi, now: () => clock.value }),
    clock,
  };
}

async function enroll(store, overrides = {}) {
  return store.enroll({
    pin: PIN,
    userId: USER_A,
    deviceId: DEVICE_A,
    retentionDays: 7,
    outbox: new TextEncoder().encode('queued-message'),
    ...overrides,
  });
}

async function run() {
  {
    const { store, clock } = makeStore();
    await enroll(store);
    assert.deepEqual(await store.getStatus({ userId: USER_A, deviceId: DEVICE_A }), {
      status: 'vault_locked',
      failedAttempts: 0,
      lockUntil: null,
      warning: false,
    });
    assert.deepEqual(await store.unlock({ pin: WRONG_PIN, userId: USER_A, deviceId: DEVICE_A }), {
      status: 'vault_locked',
      failedAttempts: 1,
      lockUntil: null,
      warning: false,
    });
    assert.equal((await store.unlock({ pin: WRONG_PIN, userId: USER_A, deviceId: DEVICE_A })).failedAttempts, 2);
    const third = await store.unlock({ pin: WRONG_PIN, userId: USER_A, deviceId: DEVICE_A });
    assert.equal(third.status, 'backoff_locked');
    assert.equal(third.lockUntil, clock.value + 10 * 60 * 1000);
    await assert.rejects(store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A }), /Vault is locked/);
    clock.value = third.lockUntil;
    assert.equal((await store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A })).status, 'vault_unlocked');
  }

  {
    const { store, clock } = makeStore();
    await enroll(store);
    assert.equal((await store.unlock({ pin: WRONG_PIN, userId: USER_A, deviceId: DEVICE_A })).failedAttempts, 1);
    assert.equal((await store.unlock({ pin: WRONG_PIN, userId: USER_A, deviceId: DEVICE_A })).failedAttempts, 2);
    const third = await store.unlock({ pin: WRONG_PIN, userId: USER_A, deviceId: DEVICE_A });
    assert.equal(third.status, 'backoff_locked');
    clock.value = third.lockUntil;
    const fourth = await store.unlock({ pin: WRONG_PIN, userId: USER_A, deviceId: DEVICE_A });
    assert.equal(fourth.failedAttempts, 4);
    clock.value = fourth.lockUntil;
    const fifth = await store.unlock({ pin: WRONG_PIN, userId: USER_A, deviceId: DEVICE_A });
    assert.equal(fifth.failedAttempts, 5);
    assert.equal(fifth.warning, true);
    clock.value = fifth.lockUntil;
    assert.deepEqual(await store.unlock({ pin: WRONG_PIN, userId: USER_A, deviceId: DEVICE_A }), {
      status: 'wiped',
      reason: 'sixth_failed_attempt',
    });
    assert.deepEqual(await store.getStatus({ userId: USER_A, deviceId: DEVICE_A }), { status: 'vault_disabled' });
  }

  {
    const { store, adapter, clock } = makeStore();
    await enroll(store);
    await store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A });
    await store.putOutbox(new TextEncoder().encode('preserved-outbox'));
    assert.deepEqual(await store.getOutbox(), new TextEncoder().encode('preserved-outbox'));
    await store.lock();
    clock.value += 7 * 24 * 60 * 60 * 1000;
    assert.equal((await store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A })).status, 'retention_expired');
    assert.equal((await store.getStatus({ userId: USER_A, deviceId: DEVICE_A })).status, 'retention_expired');
    const snapshot = adapter.snapshot();
    assert.equal(JSON.stringify(snapshot).includes('preserved-outbox'), false);
    assert.equal(JSON.stringify(snapshot).includes(PIN), false);
    await store.revalidate({
      pin: PIN,
      userId: USER_A,
      deviceId: DEVICE_A,
      lastAuthenticatedAt: 1_800_000_000_000,
    });
    assert.deepEqual(await store.getOutbox(), new TextEncoder().encode('preserved-outbox'));
  }

  {
    const { store, clock } = makeStore();
    await enroll(store);
    await store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A });
    await store.lock();
    clock.value += 7 * 24 * 60 * 60 * 1000;
    assert.equal((await store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A })).status, 'retention_expired');
    let sixth;
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      sixth = await store.revalidate({
        pin: WRONG_PIN,
        userId: USER_A,
        deviceId: DEVICE_A,
        lastAuthenticatedAt: clock.value,
      });
    }
    assert.equal(sixth.status, 'wiped');
    assert.deepEqual(await store.getStatus({ userId: USER_A, deviceId: DEVICE_A }), { status: 'vault_disabled' });
  }

  {
    const { store, clock } = makeStore();
    await enroll(store);
    await store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A });
    await store.lock();
    clock.value = 1_800_000_000_000 - CLOCK_ROLLBACK_TOLERANCE_MS - 1;
    assert.equal((await store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A })).status, 'clock_rollback');
    clock.value = 1_800_000_000_000;
    await store.revalidate({
      pin: PIN,
      userId: USER_A,
      deviceId: DEVICE_A,
      lastAuthenticatedAt: 1_800_000_000_000,
    });
    assert.equal((await store.getStatus({ userId: USER_A, deviceId: DEVICE_A })).status, 'vault_unlocked');
  }

  {
    const { store, adapter } = makeStore();
    await enroll(store);
    const active = await adapter.get(`vault-active:${USER_A}:${DEVICE_A}`);
    const prefix = `vault:${USER_A}:${DEVICE_A}:${active.generation}:`;
    const journal = await adapter.get(`${prefix}journal`);
    await adapter.put(`${prefix}journal`, { ...journal, failedAttempts: 0, tag: 'tampered' });
    await assert.rejects(store.getStatus({ userId: USER_A, deviceId: DEVICE_A }), /Vault integrity failure/);
    await adapter.put(`${prefix}journal`, journal);
    const state = await adapter.get(`${prefix}state`);
    await adapter.put(`${prefix}state`, { ...state, ciphertext: 'tampered' });
    await assert.rejects(store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A }), /Vault integrity failure/);
  }

  {
    const adapter = createMemoryAdapter();
    const failingAdapter = {
      ...adapter,
      atomicWrite: async () => { throw new Error('Quota exceeded'); },
    };
    const failingStore = createVaultStore({ adapter: failingAdapter, cryptoApi, now: () => 1_800_000_000_000 });
    await assert.rejects(enroll(failingStore), /Quota exceeded/);
    assert.deepEqual(await createVaultStore({ adapter, cryptoApi, now: () => 1_800_000_000_000 })
      .getStatus({ userId: USER_A, deviceId: DEVICE_A }), { status: 'vault_disabled' });
  }

  {
    const { store, adapter } = makeStore();
    await enroll(store);
    await store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A });
    await store.putOutbox(new TextEncoder().encode('original-outbox'));
    const original = adapter.snapshot();
    const failingAdapter = {
      ...adapter,
      atomicWrite: async () => { throw new Error('Interrupted write'); },
    };
    const failingStore = createVaultStore({ adapter: failingAdapter, cryptoApi, now: () => 1_800_000_000_000 });
    await assert.rejects(failingStore.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A }), /Interrupted write/);
    assert.deepEqual(adapter.snapshot(), original);
  }

  {
    const { store, adapter } = makeStore();
    await enroll(store);
    await enroll(store, { userId: 'user-b', deviceId: 'device-b', outbox: new TextEncoder().encode('user-b-outbox') });
    await store.revoke({ userId: USER_A, deviceId: DEVICE_A });
    assert.deepEqual(await store.getStatus({ userId: USER_A, deviceId: DEVICE_A }), { status: 'vault_disabled' });
    assert.equal((await store.getStatus({ userId: 'user-b', deviceId: 'device-b' })).status, 'vault_locked');
    const activeB = await adapter.get('vault-active:user-b:device-b');
    assert(activeB, 'Revoke removed the other user/device active record.');
  }

  {
    const { store, clock } = makeStore();
    await enroll(store);
    await store.unlock({ pin: WRONG_PIN, userId: USER_A, deviceId: DEVICE_A });
    await store.unlock({ pin: WRONG_PIN, userId: USER_A, deviceId: DEVICE_A });
    const third = await store.unlock({ pin: WRONG_PIN, userId: USER_A, deviceId: DEVICE_A });
    assert.equal(third.status, 'backoff_locked');
    assert.equal(third.failedAttempts, 3);
    clock.value -= 10 * 60 * 1000 + CLOCK_ROLLBACK_TOLERANCE_MS;
    const rollback = await store.unlock({ pin: WRONG_PIN, userId: USER_A, deviceId: DEVICE_A });
    assert.equal(rollback.status, 'clock_rollback');
    assert.equal((await store.getStatus({ userId: USER_A, deviceId: DEVICE_A })).failedAttempts, 3,
      'Clock rollback must not reset the consecutive-failure counter.');

    let sixth;
    for (let attempt = 4; attempt <= 6; attempt += 1) {
      sixth = await store.revalidate({
        pin: WRONG_PIN,
        userId: USER_A,
        deviceId: DEVICE_A,
        lastAuthenticatedAt: clock.value,
      });
      // Characterization: after clock rollback, attempts 4-6 continue without a 10-minute wait.
    }
    assert.equal(sixth.status, 'wiped');
    assert.deepEqual(await store.getStatus({ userId: USER_A, deviceId: DEVICE_A }), { status: 'vault_disabled' });
  }

  {
    const adapter = createMemoryAdapter();
    const first = createVaultStore({ adapter, cryptoApi, now: () => 1_800_000_000_000 });
    await enroll(first);
    await first.unlock({ pin: WRONG_PIN, userId: USER_A, deviceId: DEVICE_A });
    await first.unlock({ pin: WRONG_PIN, userId: USER_A, deviceId: DEVICE_A });
    await first.unlock({ pin: WRONG_PIN, userId: USER_A, deviceId: DEVICE_A });
    const restarted = createVaultStore({ adapter, cryptoApi, now: () => 1_800_000_000_000 + 60 * 1000 });
    await assert.rejects(restarted.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A }), /Vault is locked/,
      'A restarted store retains the wall-clock backoff but not the in-memory monotonic timer.');
  }

  {
    let wallClock = 1_800_000_000_000;
    let monoClock = 1000;
    const adapter = createMemoryAdapter();
    const store = createVaultStore({
      adapter,
      cryptoApi,
      now: () => wallClock,
      monotonicNow: () => monoClock,
    });
    await enroll(store);
    await store.unlock({ pin: WRONG_PIN, userId: USER_A, deviceId: DEVICE_A });
    await store.unlock({ pin: WRONG_PIN, userId: USER_A, deviceId: DEVICE_A });
    await store.unlock({ pin: WRONG_PIN, userId: USER_A, deviceId: DEVICE_A });
    wallClock += 11 * 60 * 1000;
    monoClock += 60 * 1000;
    await assert.rejects(store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A }), /Vault is locked/,
      'Wall-clock advancement must not bypass backoff while monotonic time remains under the 10-minute lock.');
  }

  {
    const adapter = createMemoryAdapter();
    const first = createVaultStore({ adapter, cryptoApi, now: () => 1_800_000_000_000 });
    await enroll(first);
    await first.unlock({ pin: WRONG_PIN, userId: USER_A, deviceId: DEVICE_A });
    await first.unlock({ pin: WRONG_PIN, userId: USER_A, deviceId: DEVICE_A });
    await first.unlock({ pin: WRONG_PIN, userId: USER_A, deviceId: DEVICE_A });
    const restarted = createVaultStore({ adapter, cryptoApi, now: () => 1_800_000_000_000 + 11 * 60 * 1000 });
    assert.equal((await restarted.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A })).status, 'vault_unlocked',
      'Characterization: after restart, only the wall-clock deadline remains; advancing wall clock beyond it ends backoff.');
  }

  {
    const { store } = makeStore();
    await enroll(store);
    const settled = await Promise.allSettled(Array.from({ length: 10 }, () =>
      store.unlock({ pin: WRONG_PIN, userId: USER_A, deviceId: DEVICE_A })));
    const fulfilled = settled.filter((result) => result.status === 'fulfilled').map((result) => result.value);
    assert.equal(fulfilled.length, 3, 'Parallel attempts should be serialized and stop once the third starts backoff.');
    assert.equal(fulfilled.at(-1).status, 'backoff_locked');
    const status = await store.getStatus({ userId: USER_A, deviceId: DEVICE_A });
    assert.equal(status.status, 'backoff_locked');
    assert.equal(status.failedAttempts, 3);
  }

  {
    const { store, adapter } = makeStore();
    await enroll(store);
    await store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A });
    const active = await adapter.get(`vault-active:${USER_A}:${DEVICE_A}`);
    await adapter.put(`vault:other:device:${active.generation}:staged`, { ciphertext: 'stale-generation' });
    await adapter.put(`vault:${USER_A}:${DEVICE_A}:another-generation:staged`, { ciphertext: 'old-generation' });
    await store.revoke({ userId: USER_A, deviceId: DEVICE_A });
    assert.deepEqual((await adapter.list(`vault:${USER_A}:${DEVICE_A}:`)), []);
  }

  {
    const { store, adapter } = makeStore();
    await enroll(store);
    await store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A });
    const operations = await Promise.allSettled([
      store.replace({ userId: USER_A, deviceId: DEVICE_A }),
      store.putOutbox(new TextEncoder().encode('parallel-with-replace')),
    ]);
    assert.equal(operations.filter((result) => result.status === 'fulfilled').length >= 1, true,
      'Replace and putOutbox serialization must not deadlock.');
    assert.equal((await adapter.list(`vault:${USER_A}:${DEVICE_A}:`)).length, 0,
      'Replace must leave no encrypted generations for the target binding.');
  }

  {
    const { store } = makeStore();
    await enroll(store);
    await store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A });
    await store.putSnapshot({ user: { id: 1, full_name: 'Test', role: 'staff', department_id: 1 }, depts: [], deptId: 1, savedAt: '2026-01-01T00:00:00.000Z' });
    assert.equal(typeof (await store.getSnapshot()).user.full_name, 'string');
    await store.deleteSnapshot({ userId: USER_A, deviceId: DEVICE_A });
    assert.equal(await store.getSnapshot(), null);
  }

  {
    const { store, adapter } = makeStore();
    await enroll(store);
    await store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A });
    const diskOnly = createVaultStore({
      adapter,
      cryptoApi,
      now: () => 1_800_000_000_000,
    });
    assert.equal((await diskOnly.getStatus({ userId: USER_A, deviceId: DEVICE_A })).status, 'vault_locked');
  }

  {
    const { store, clock } = makeStore();
    await enroll(store);
    await store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A });
    await assert.rejects(store.revalidate({
      pin: PIN,
      userId: USER_A,
      deviceId: DEVICE_A,
      lastAuthenticatedAt: clock.value + CLOCK_ROLLBACK_TOLERANCE_MS + 1,
    }), (error) => {
      assert.equal(error.code, 'DEVICE_CLOCK_BEHIND');
      assert.equal(error.message, 'Device clock is more than 5 minutes behind. Correct the device clock and try again.');
      return true;
    },
    'Future server authenticated timestamp was changed in the old range test; characterization keeps the real rollback recovery scenario.');
    await assert.rejects(store.revalidate({
      pin: PIN,
      userId: USER_A,
      deviceId: DEVICE_A,
      lastAuthenticatedAt: clock.value - 365 * 24 * 60 * 60 * 1000,
    }), /lastAuthenticatedAt is out of range/);
  }

  {
    const clock = { value: 1_800_000_000_000 };
    const adapter = createMemoryAdapter();
    const store = createVaultStore({ adapter, cryptoApi, now: () => clock.value });
    await enroll(store);
    await store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A });
    await store.lock();
    clock.value -= CLOCK_ROLLBACK_TOLERANCE_MS + 1;
    assert.equal((await store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A })).status, 'clock_rollback');

    await assert.rejects(store.revalidate({
      pin: PIN,
      userId: USER_A,
      deviceId: DEVICE_A,
      lastAuthenticatedAt: 1_800_000_000_000,
    }), (error) => {
      assert.equal(error.code, 'DEVICE_CLOCK_BEHIND');
      assert.equal(error.message, 'Device clock is more than 5 minutes behind. Correct the device clock and try again.');
      return true;
    },
      'Characterization: clock-rollback recovery with an older wall clock and the original authenticated timestamp is blocked.');
    assert.equal((await store.getStatus({ userId: USER_A, deviceId: DEVICE_A })).status, 'clock_rollback');
    await assert.rejects(store.getOutbox(), /Vault is locked/,
      'A rejected rollback recovery must not set an in-memory unlocked context.');
    const counter = await adapter.get(`vault:${USER_A}:${DEVICE_A}:${(await adapter.get(`vault-active:${USER_A}:${DEVICE_A}`)).generation}:journal`);
    assert.equal(counter.failedAttempts, 0,
      'A successful PIN range rejection must not change the failure counter.');

    await assert.rejects(store.revalidate({
      pin: WRONG_PIN,
      userId: USER_A,
      deviceId: DEVICE_A,
      lastAuthenticatedAt: 1_800_000_000_000,
    }), (error) => {
      assert.equal(error.code, 'DEVICE_CLOCK_BEHIND');
      assert.equal(error.message, 'Device clock is more than 5 minutes behind. Correct the device clock and try again.');
      return true;
    },
      'The range check must run before PIN verification, so a wrong PIN cannot increment the counter.');
    const counterAfterWrongRange = await adapter.get(`vault:${USER_A}:${DEVICE_A}:${(await adapter.get(`vault-active:${USER_A}:${DEVICE_A}`)).generation}:journal`);
    assert.equal(counterAfterWrongRange.failedAttempts, 0);
  }

  {
    const { store } = makeStore();
    await enroll(store);
    await store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A });
    await Promise.all(Array.from({ length: 20 }, (_, index) =>
      store.putOutbox(new TextEncoder().encode(`outbox-${index}`))));
    const finalOutbox = new TextDecoder().decode(await store.getOutbox());
    assert.match(finalOutbox, /^outbox-(?:[0-9]|1[0-9])$/,
      'Characterization: 20 parallel writes prove ordering/corruption behavior only; this test does not prove lost-update safety. Per-record outbox is VAULT-OUTBOX work.');
  }

  {
    const { store, clock } = makeStore();
    await enroll(store);
    await store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A });
    await store.lock();
    clock.value += 7 * 24 * 60 * 60 * 1000;
    assert.equal((await store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A })).status, 'retention_expired');
    const failure = await store.revalidate({
      pin: WRONG_PIN,
      userId: USER_A,
      deviceId: DEVICE_A,
      lastAuthenticatedAt: clock.value,
    });
    assert.equal(failure.failedAttempts, 1);
    assert.equal((await store.getStatus({ userId: USER_A, deviceId: DEVICE_A })).failedAttempts, 1);
  }

  {
    const { store } = makeStore();
    await enroll(store);
    const failure = await store.verifySnapshot({
      pin: WRONG_PIN,
      userId: USER_A,
      deviceId: DEVICE_A,
      verification: { outboxHash: '', cacheCount: 0, cacheHashes: {} },
    });
    assert.equal(failure.failedAttempts, 1);
    assert.equal((await store.getStatus({ userId: USER_A, deviceId: DEVICE_A })).failedAttempts, 1);
  }

  {
    const { store, clock } = makeStore();
    await enroll(store);
    let sixth;
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      if (attempt >= 4) {
        const locked = await store.getStatus({ userId: USER_A, deviceId: DEVICE_A });
        clock.value = locked.lockUntil;
      }
      sixth = await store.verifySnapshot({
        pin: WRONG_PIN,
        userId: USER_A,
        deviceId: DEVICE_A,
        verification: { outboxHash: '', cacheCount: 0, cacheHashes: {} },
      });
    }
    assert.equal(sixth.status, 'wiped');
    assert.deepEqual(await store.getStatus({ userId: USER_A, deviceId: DEVICE_A }), { status: 'vault_disabled' });
  }

  {
    const adapter = createMemoryAdapter();
    const store = createVaultStore({ adapter, cryptoApi, now: () => 1_800_000_000_000 });
    const settled = await Promise.allSettled([
      store.enroll({ pin: PIN, userId: USER_A, deviceId: DEVICE_A, retentionDays: 7 }),
      store.enroll({ pin: PIN, userId: USER_A, deviceId: DEVICE_A, retentionDays: 7 }),
    ]);
    assert.equal(settled.filter((result) => result.status === 'fulfilled').length, 1,
      'Concurrent enroll calls must not publish two competing vault generations.');
  }

  const logCalls = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  console.log = (...args) => logCalls.push(args);
  console.warn = (...args) => logCalls.push(args);
  console.error = (...args) => logCalls.push(args);
  try {
    const { store } = makeStore();
    await enroll(store);
    await store.unlock({ pin: PIN, userId: USER_A, deviceId: DEVICE_A });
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
    .then(() => console.log('PASS vault store state machine and storage tests'))
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}
