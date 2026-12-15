'use strict';

const SESSION_SNAPSHOT_VAULT_ENABLED = false;
const LEGACY_SESSION_KEY = 'ecmsOfflineSession';
const DEVICE_ID_KEY = 'ecmsVaultDeviceId';

function assertString(value, name) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${name} is required`);
}

function normalizeSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new TypeError('Session snapshot is invalid');
  }
  if (!snapshot.user || typeof snapshot.user !== 'object' || Array.isArray(snapshot.user)
    || !Number.isSafeInteger(Number(snapshot.user.id))
    || !Array.isArray(snapshot.depts)
    || !Number.isSafeInteger(Number(snapshot.deptId))) {
    throw new TypeError('Session snapshot is invalid');
  }
  const allowedUserKeys = ['id', 'full_name', 'role', 'department_id'];
  if (Object.keys(snapshot.user).some((key) => !allowedUserKeys.includes(key))) {
    throw new TypeError('Session snapshot contains unsupported user data');
  }
  const allowedDepartmentKeys = ['id', 'code', 'name', 'name_ur', 'icon'];
  if (snapshot.depts.some((department) => !department || typeof department !== 'object'
    || Array.isArray(department)
    || Object.keys(department).some((key) => !allowedDepartmentKeys.includes(key)))) {
    throw new TypeError('Session snapshot contains unsupported department data');
  }
  return {
    user: {
      id: Number(snapshot.user.id),
      full_name: snapshot.user.full_name,
      role: snapshot.user.role,
      department_id: snapshot.user.department_id,
    },
    depts: snapshot.depts.map((department) => ({
      id: Number(department.id),
      code: department.code,
      name: department.name,
      name_ur: department.name_ur,
      icon: department.icon,
    })),
    deptId: Number(snapshot.deptId),
    savedAt: snapshot.savedAt,
  };
}

function createDeviceId(storage = localStorage) {
  const existing = storage.getItem(DEVICE_ID_KEY);
  if (existing && /^[A-Za-z0-9_-]{16,80}$/.test(existing)) return existing;
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const deviceId = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  storage.setItem(DEVICE_ID_KEY, deviceId);
  return deviceId;
}

function createSessionSnapshotManager(options = {}) {
  const enabled = options.enabled === undefined ? SESSION_SNAPSHOT_VAULT_ENABLED : options.enabled;
  const storage = options.storage || sessionStorage;
  const deviceStorage = options.deviceStorage || localStorage;
  const vaultStore = options.vaultStore;
  const deviceId = options.deviceId || (enabled ? createDeviceId(deviceStorage) : null);

  function clearLegacy() {
    storage.removeItem(LEGACY_SESSION_KEY);
  }

  async function save({ userId, snapshot }) {
    assertString(String(userId), 'User ID');
    const normalized = normalizeSnapshot(snapshot);
    if (!enabled) {
      storage.setItem(LEGACY_SESSION_KEY, JSON.stringify(normalized));
      return { status: 'legacy' };
    }
    clearLegacy();
    if (!vaultStore || typeof vaultStore.putSnapshot !== 'function') {
      return { status: 'unavailable' };
    }
    try {
      await vaultStore.putSnapshot(normalized);
      return { status: 'vault' };
    } catch (error) {
      if (/Vault is locked|Vault is not enrolled/.test(error.message)) return { status: 'unavailable' };
      throw error;
    }
  }

  async function restore({ userId }) {
    assertString(String(userId), 'User ID');
    if (!enabled) {
      try {
        const snapshot = JSON.parse(storage.getItem(LEGACY_SESSION_KEY) || 'null');
        return snapshot ? normalizeSnapshot(snapshot) : null;
      } catch {
        return null;
      }
    }
    clearLegacy();
    if (!vaultStore || typeof vaultStore.getSnapshot !== 'function') return null;
    try {
      const snapshot = await vaultStore.getSnapshot();
      return snapshot ? normalizeSnapshot(snapshot) : null;
    } catch (error) {
      if (/Vault is locked|Vault is not enrolled|Vault snapshot integrity failure/.test(error.message)) return null;
      throw error;
    }
  }

  async function clear({ userId }) {
    clearLegacy();
    if (!enabled || !vaultStore || typeof vaultStore.deleteSnapshot !== 'function' || !userId) return;
    await vaultStore.deleteSnapshot({ userId: String(userId), deviceId });
  }

  return Object.freeze({ enabled, save, restore, clear, clearLegacy });
}

function tokenUserId(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')
      + '='.repeat((4 - parts[1].length % 4) % 4)));
    return Number.isSafeInteger(Number(payload.id)) ? String(payload.id) : null;
  } catch {
    return null;
  }
}

const sessionSnapshotApi = Object.freeze({
  SESSION_SNAPSHOT_VAULT_ENABLED,
  LEGACY_SESSION_KEY,
  DEVICE_ID_KEY,
  createSessionSnapshotManager,
  tokenUserId,
});

if (typeof module !== 'undefined' && module.exports) {
  module.exports = sessionSnapshotApi;
} else {
  globalThis.EMSSessionSnapshot = sessionSnapshotApi;
}
