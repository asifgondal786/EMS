'use strict';

const FORMAT_VERSION = 1;
const KDF_ITERATIONS = 600000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const DEK_BYTES = 32;
const TAG_BITS = 128;
const RECORD_TYPES = new Set(['chat_cache', 'mutations']);
const webCrypto = globalThis.crypto;

if (!webCrypto || !webCrypto.subtle) {
  throw new Error('WebCrypto is unavailable');
}

const textEncoder = new TextEncoder();

function validatePinFormat(pin) {
  if (typeof pin !== 'string' || !/^[0-9]{6,8}$/.test(pin)) {
    throw new Error('PIN must contain 6 to 8 digits');
  }
  return true;
}

function validatePin(pin) {
  validatePinFormat(pin);

  const digits = Array.from(pin, Number);
  const repeated = digits.every((digit) => digit === digits[0]);
  const ascending = digits.every((digit, index) => index === 0 || digit === digits[index - 1] + 1);
  const descending = digits.every((digit, index) => index === 0 || digit === digits[index - 1] - 1);
  if (repeated || ascending || descending) {
    throw new Error('Choose a less predictable PIN');
  }
  return true;
}

function assertBinding(value, name) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
}

function assertExactKeys(value, expected, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} is invalid`);
  }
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

function randomBytes(length) {
  return webCrypto.getRandomValues(new Uint8Array(length));
}

function asBytes(value) {
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
  }
  throw new TypeError('Plaintext must be a byte buffer');
}

function wrapAdditionalData(deviceId, userId) {
  return textEncoder.encode(JSON.stringify(['ECMS-Vault', FORMAT_VERSION, 'dek-wrap', deviceId, userId]));
}

function recordAdditionalData(record) {
  return textEncoder.encode(JSON.stringify([
    'ECMS-Vault',
    FORMAT_VERSION,
    record.deviceId,
    record.userId,
    record.recordType,
    record.recordKey,
  ]));
}

async function deriveWrappingKey(pin, salt) {
  const pinBytes = textEncoder.encode(pin);
  let material;
  try {
    material = await webCrypto.subtle.importKey('raw', pinBytes, 'PBKDF2', false, ['deriveKey']);
  } finally {
    pinBytes.fill(0);
  }
  return webCrypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: KDF_ITERATIONS },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function importDataKey(rawKey) {
  return webCrypto.subtle.importKey(
    'raw',
    rawKey,
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt'],
  );
}

function freezeDeep(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(freezeDeep);
    Object.freeze(value);
  }
  return value;
}

function validateRecordType(recordType) {
  if (!RECORD_TYPES.has(recordType)) throw new TypeError('Record type is unsupported');
}

function createRecordContext(dataKey, deviceId, userId) {
  async function encryptRecord(recordType, recordKey, plaintext) {
    validateRecordType(recordType);
    assertBinding(recordKey, 'Record key');
    const iv = randomBytes(IV_BYTES);
    const binding = { deviceId, userId, recordType, recordKey };
    const plaintextBytes = asBytes(plaintext);
    let ciphertext;
    try {
      ciphertext = await webCrypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: recordAdditionalData(binding), tagLength: TAG_BITS },
        dataKey,
        plaintextBytes,
      );
    } finally {
      plaintextBytes.fill(0);
    }
    return freezeDeep({
      formatVersion: FORMAT_VERSION,
      deviceId,
      userId,
      recordType,
      recordKey,
      iv: toBase64Url(iv),
      ciphertext: toBase64Url(new Uint8Array(ciphertext)),
    });
  }

  async function decryptRecord(record) {
    assertExactKeys(record, ['formatVersion', 'deviceId', 'userId', 'recordType', 'recordKey', 'iv', 'ciphertext'], 'Record');
    if (record.formatVersion !== FORMAT_VERSION) throw new Error('Unsupported vault format version');
    validateRecordType(record.recordType);
    assertBinding(record.recordKey, 'Record key');
    if (record.deviceId !== deviceId || record.userId !== userId) {
      throw new Error('Record authentication failed');
    }

    const iv = fromBase64Url(record.iv, 'Record IV');
    const ciphertext = fromBase64Url(record.ciphertext, 'Record ciphertext');
    if (iv.length !== IV_BYTES || ciphertext.length < TAG_BITS / 8) {
      throw new TypeError('Record cryptographic data is invalid');
    }
    try {
      const plaintext = await webCrypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: recordAdditionalData(record), tagLength: TAG_BITS },
        dataKey,
        ciphertext,
      );
      return new Uint8Array(plaintext);
    } catch {
      throw new Error('Record authentication failed');
    }
  }

  return Object.freeze({ encryptRecord, decryptRecord });
}

function validateMetadata(metadata) {
  assertExactKeys(
    metadata,
    ['formatVersion', 'kdf', 'cipher', 'deviceId', 'userId', 'salt', 'wrapIv', 'wrappedDek'],
    'Vault metadata',
  );
  if (metadata.formatVersion !== FORMAT_VERSION) throw new Error('Unsupported vault format version');
  assertBinding(metadata.deviceId, 'Device ID');
  assertBinding(metadata.userId, 'User ID');
  assertExactKeys(metadata.kdf, ['name', 'hash', 'iterations'], 'KDF parameters');
  assertExactKeys(metadata.cipher, ['name', 'keyLength', 'tagLength'], 'Cipher parameters');
  if (metadata.kdf.name !== 'PBKDF2'
    || metadata.kdf.hash !== 'SHA-256'
    || metadata.kdf.iterations !== KDF_ITERATIONS
    || metadata.cipher.name !== 'AES-GCM'
    || metadata.cipher.keyLength !== 256
    || metadata.cipher.tagLength !== TAG_BITS) {
    throw new Error('Unsupported or weak vault cryptographic parameters');
  }

  const salt = fromBase64Url(metadata.salt, 'Vault salt');
  const wrapIv = fromBase64Url(metadata.wrapIv, 'Wrapped key IV');
  const wrappedDek = fromBase64Url(metadata.wrappedDek, 'Wrapped key');
  if (salt.length !== SALT_BYTES || wrapIv.length !== IV_BYTES || wrappedDek.length !== DEK_BYTES + TAG_BITS / 8) {
    throw new TypeError('Vault cryptographic data is invalid');
  }
  return { salt, wrapIv, wrappedDek };
}

async function createVault(pin, bindings) {
  validatePin(pin);
  if (!bindings || typeof bindings !== 'object') throw new TypeError('Vault bindings are required');
  const { deviceId, userId } = bindings;
  assertBinding(deviceId, 'Device ID');
  assertBinding(userId, 'User ID');

  const salt = randomBytes(SALT_BYTES);
  const wrapIv = randomBytes(IV_BYTES);
  const rawDataKey = randomBytes(DEK_BYTES);
  let dataKey;
  let wrappedDek;
  try {
    const wrappingKey = await deriveWrappingKey(pin, salt);
    dataKey = await importDataKey(rawDataKey);
    wrappedDek = await webCrypto.subtle.encrypt(
      { name: 'AES-GCM', iv: wrapIv, additionalData: wrapAdditionalData(deviceId, userId), tagLength: TAG_BITS },
      wrappingKey,
      rawDataKey,
    );
  } finally {
    rawDataKey.fill(0);
  }

  const metadata = freezeDeep({
    formatVersion: FORMAT_VERSION,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: KDF_ITERATIONS },
    cipher: { name: 'AES-GCM', keyLength: 256, tagLength: TAG_BITS },
    deviceId,
    userId,
    salt: toBase64Url(salt),
    wrapIv: toBase64Url(wrapIv),
    wrappedDek: toBase64Url(new Uint8Array(wrappedDek)),
  });
  return Object.freeze({ metadata, ...createRecordContext(dataKey, deviceId, userId) });
}

async function unlockVault(pin, metadata) {
  validatePinFormat(pin);
  const { salt, wrapIv, wrappedDek } = validateMetadata(metadata);
  const wrappingKey = await deriveWrappingKey(pin, salt);
  let rawDataKey;
  try {
    rawDataKey = new Uint8Array(await webCrypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: wrapIv,
        additionalData: wrapAdditionalData(metadata.deviceId, metadata.userId),
        tagLength: TAG_BITS,
      },
      wrappingKey,
      wrappedDek,
    ));
    if (rawDataKey.length !== DEK_BYTES) throw new Error('Invalid key length');
    const dataKey = await importDataKey(rawDataKey);
    return createRecordContext(dataKey, metadata.deviceId, metadata.userId);
  } catch {
    throw new Error('Invalid PIN or vault data');
  } finally {
    if (rawDataKey) rawDataKey.fill(0);
  }
}

const vaultCryptoApi = Object.freeze({
  FORMAT_VERSION,
  KDF_ITERATIONS,
  validatePinFormat,
  validatePin,
  createVault,
  unlockVault,
});

if (typeof module !== 'undefined' && module.exports) {
  module.exports = vaultCryptoApi;
} else {
  globalThis.EMSVaultCrypto = vaultCryptoApi;
}
