'use strict';

const assert = require('node:assert/strict');
const {
  FORMAT_VERSION,
  KDF_ITERATIONS,
  validatePin,
  validatePinFormat,
  createVault,
  unlockVault,
} = require('../public/vault-crypto');

const PIN = '582941';
const WRONG_PIN = '582942';
const BINDINGS = { deviceId: 'device-1', userId: 'user-7' };

function clone(value) {
  return structuredClone(value);
}

function alterBase64Url(value) {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
  const bytes = Buffer.from(padded, 'base64');
  bytes[0] ^= 1;
  return bytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function run() {
  assert.equal(FORMAT_VERSION, 1);
  assert.equal(KDF_ITERATIONS, 600000);
  for (const pin of ['12345', '123456789', '12345a', '１２３４５６', '', null]) {
    assert.throws(() => validatePin(pin), /PIN must contain 6 to 8 digits/);
    assert.throws(() => validatePinFormat(pin), /PIN must contain 6 to 8 digits/);
  }
  for (const pin of ['123456', '000000', '111111', '654321', '1234567', '87654321']) {
    assert.throws(() => validatePin(pin), /less predictable/);
  }
  assert.equal(validatePin(PIN), true);
  assert.equal(validatePinFormat(PIN), true);
  assert.equal(validatePinFormat('123456'), true, 'unlock format validation must not apply strength blocklist');

  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  const logCalls = [];
  console.log = (...args) => logCalls.push(args);
  console.warn = (...args) => logCalls.push(args);
  console.error = (...args) => logCalls.push(args);
  try {
    const created = await createVault(PIN, BINDINGS);
    const unlocked = await unlockVault(PIN, created.metadata);
    assert.deepEqual(Object.keys(created).sort(), ['decryptRecord', 'encryptRecord', 'metadata']);
    assert.deepEqual(Object.keys(unlocked).sort(), ['decryptRecord', 'encryptRecord']);
    assert.equal(JSON.stringify(created.metadata).includes(PIN), false);
    assert.equal(Object.values(created.metadata).some((value) => value && typeof value === 'object' && 'extractable' in value), false);
    assert.equal(Object.hasOwn(created, 'key'), false);
    assert.equal(Object.hasOwn(created, 'dataKey'), false);

    const plaintext = new TextEncoder().encode('vault crypto test payload');
    const recordA = await created.encryptRecord('chat_cache', 'opaque-1', plaintext);
    const recordB = await created.encryptRecord('chat_cache', 'opaque-1', plaintext);
    assert.notEqual(recordA.iv, recordB.iv, 'each encryption must use a fresh IV');
    assert.deepEqual(await unlocked.decryptRecord(recordA), plaintext);
    assert.deepEqual(await unlocked.decryptRecord(recordB), plaintext);

    await assert.rejects(unlockVault(WRONG_PIN, created.metadata), {
      message: 'Invalid PIN or vault data',
    });
    const tamperedWrappedKey = { ...created.metadata, wrappedDek: alterBase64Url(created.metadata.wrappedDek) };
    await assert.rejects(unlockVault(PIN, tamperedWrappedKey), {
      message: 'Invalid PIN or vault data',
    });
    const tamperedRecord = { ...recordA, ciphertext: alterBase64Url(recordA.ciphertext) };
    await assert.rejects(unlocked.decryptRecord(tamperedRecord), {
      message: 'Record authentication failed',
    });
    await assert.rejects(unlocked.decryptRecord({ ...recordA, recordKey: 'other-record' }), {
      message: 'Record authentication failed',
    });

    await assert.rejects(unlockVault(PIN, { ...created.metadata, formatVersion: 2 }), /Unsupported vault format version/);
    await assert.rejects(unlocked.decryptRecord({ ...recordA, formatVersion: 2 }), /Unsupported vault format version/);

    const weakIterations = clone(created.metadata);
    weakIterations.kdf.iterations = KDF_ITERATIONS - 1;
    await assert.rejects(unlockVault(PIN, weakIterations), /Unsupported or weak vault cryptographic parameters/);
    const weakSalt = clone(created.metadata);
    weakSalt.salt = Buffer.alloc(15).toString('base64url');
    await assert.rejects(unlockVault(PIN, weakSalt), /Vault cryptographic data is invalid/);
    const weakTag = clone(created.metadata);
    weakTag.cipher.tagLength = 96;
    await assert.rejects(unlockVault(PIN, weakTag), /Unsupported or weak vault cryptographic parameters/);

    assert.equal(JSON.stringify(created.metadata).includes(PIN), false);
    assert.deepEqual(logCalls, [], 'crypto operations must not log secrets or key material');
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
  }
}

module.exports = { run };

if (require.main === module) {
  run()
    .then(() => console.log('PASS vault crypto WebCrypto PIN, wrapping, authenticated records, and format checks'))
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}
