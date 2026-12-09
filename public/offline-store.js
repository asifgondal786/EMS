/* Per-user IndexedDB outbox and bounded chat cache. Authentication tokens are never stored here. */
'use strict';

function orderOfflineMutations(items) {
  return [...items].sort((a, b) => {
    const aSequence = Number(a.sequence);
    const bSequence = Number(b.sequence);
    if (Number.isFinite(aSequence) && Number.isFinite(bSequence) && aSequence !== bSequence) return aSequence - bSequence;
    return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
  });
}

function reconcileChatMessages(current, incoming) {
  const merged = [...current];
  for (const message of incoming) {
    const index = merged.findIndex((item) => (
      (message.client_id && item.client_id === message.client_id)
      || (message.id !== undefined && message.id !== null && String(item.id) === String(message.id))
    ));
    if (index < 0) merged.push(message);
    else {
      const currentPending = String(merged[index].id || '').startsWith('pending-');
      const incomingPending = String(message.id || '').startsWith('pending-');
      if (currentPending && !incomingPending) {
        const confirmed = { ...merged[index], ...message, pending: false, sync_status: 'sent' };
        delete confirmed.queue_key;
        delete confirmed.queue_error;
        delete confirmed.queue_sequence;
        merged[index] = confirmed;
      } else if (!currentPending && incomingPending) {
        merged[index] = {
          ...message,
          ...merged[index],
          pending: true,
          sync_status: message.sync_status || 'pending',
          queue_key: message.queue_key,
          queue_error: message.queue_error,
          queue_sequence: message.queue_sequence,
        };
      } else merged[index] = { ...merged[index], ...message };
    }
  }
  return merged.sort((a, b) => {
    const aPending = String(a.id || '').startsWith('pending-');
    const bPending = String(b.id || '').startsWith('pending-');
    if (!aPending && !bPending && Number.isFinite(Number(a.id)) && Number.isFinite(Number(b.id))) return Number(a.id) - Number(b.id);
    if (aPending !== bPending) return aPending ? 1 : -1;
    if (aPending && bPending && Number.isFinite(Number(a.queue_sequence)) && Number.isFinite(Number(b.queue_sequence))
      && Number(a.queue_sequence) !== Number(b.queue_sequence)) return Number(a.queue_sequence) - Number(b.queue_sequence);
    return String(a.created_at || '').localeCompare(String(b.created_at || ''));
  });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { orderOfflineMutations, reconcileChatMessages };
}

if (typeof window !== 'undefined') {
  (() => {
    const DB_NAME = 'ecms-offline';
    const DB_VERSION = 2;
    const MUTATIONS = 'mutations';
    const CHAT_CACHE = 'chat_cache';
    const METADATA = 'metadata';
    const CHAT_MESSAGE_LIMIT = 60;
    const PENDING_LOGOUT_ID = 'pending-logout';
    let opening;

    function open() {
      if (!('indexedDB' in window)) return Promise.reject(new Error('Offline storage is unavailable in this browser.'));
      if (!opening) opening = new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(MUTATIONS)) db.createObjectStore(MUTATIONS, { keyPath: 'idempotencyKey' });
          if (!db.objectStoreNames.contains(CHAT_CACHE)) db.createObjectStore(CHAT_CACHE, { keyPath: 'key' });
          if (!db.objectStoreNames.contains(METADATA)) db.createObjectStore(METADATA, { keyPath: 'id' });
          const transaction = request.transaction;
          const mutations = transaction.objectStore(MUTATIONS);
          const metadata = transaction.objectStore(METADATA);
          const queued = mutations.getAll();
          queued.onsuccess = () => {
            const items = orderOfflineMutations(queued.result || []);
            let sequence = items.reduce((maximum, item) => Math.max(maximum, Number(item.sequence) || 0), 0);
            for (const item of items) {
              if (!Number.isFinite(Number(item.sequence))) mutations.put({ ...item, sequence: ++sequence });
            }
            metadata.put({ id: 'queue-sequence', value: sequence });
          };
        };
        request.onsuccess = () => {
          request.result.onversionchange = () => request.result.close();
          resolve(request.result);
        };
        request.onerror = () => reject(request.error || new Error('Could not open offline storage.'));
      });
      return opening;
    }

    function run(storeName, mode, action) {
      return open().then((db) => new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        let result;
        try { result = action(tx.objectStore(storeName)); } catch (error) { reject(error); return; }
        tx.oncomplete = () => resolve(result && 'result' in result ? result.result : undefined);
        tx.onerror = () => reject(tx.error || new Error('Offline storage failed.'));
        tx.onabort = () => reject(tx.error || new Error('Offline storage was interrupted.'));
      }));
    }

    function add(item) {
      return open().then((db) => new Promise((resolve, reject) => {
        const tx = db.transaction([MUTATIONS, METADATA], 'readwrite');
        const mutations = tx.objectStore(MUTATIONS);
        const metadata = tx.objectStore(METADATA);
        let stored;
        const existing = mutations.get(item.idempotencyKey);
        existing.onsuccess = () => {
          if (existing.result) {
            stored = { ...existing.result, ...item, sequence: existing.result.sequence };
            mutations.put(stored);
            return;
          }
          const current = metadata.get('queue-sequence');
          current.onsuccess = () => {
            const sequence = Number(current.result && current.result.value || 0) + 1;
            metadata.put({ id: 'queue-sequence', value: sequence });
            stored = { ...item, sequence };
            mutations.put(stored);
          };
        };
        tx.oncomplete = () => resolve(stored);
        tx.onerror = () => reject(tx.error || new Error('Offline storage failed.'));
        tx.onabort = () => reject(tx.error || new Error('Offline storage was interrupted.'));
      }));
    }

    const cacheKey = (userId, type, channelId) => (
      channelId === undefined ? `${Number(userId)}:${type}` : `${Number(userId)}:${type}:${Number(channelId)}`
    );
    const getChatCache = (userId, type, channelId) => run(CHAT_CACHE, 'readonly', (store) =>
      store.get(cacheKey(userId, type, channelId))).then((entry) => entry ? entry.value : null);
    const putChatCache = (userId, type, value, channelId) => run(CHAT_CACHE, 'readwrite', (store) =>
      store.put({ key: cacheKey(userId, type, channelId), userId: Number(userId), type, channelId: channelId === undefined ? null : Number(channelId), value, updatedAt: new Date().toISOString() }));
    async function putChatMessages(userId, channelId, messages) {
      const current = await getChatCache(userId, 'messages', channelId) || [];
      const confirmed = reconcileChatMessages(current, messages)
        .filter((message) => message.id !== undefined && message.id !== null && !String(message.id).startsWith('pending-'))
        .slice(-CHAT_MESSAGE_LIMIT);
      await putChatCache(userId, 'messages', confirmed, channelId);
      return confirmed;
    }
    async function clearChatCache(userId) {
      const entries = await run(CHAT_CACHE, 'readonly', (store) => store.getAll());
      const keys = entries.filter((entry) => entry.userId === Number(userId)).map((entry) => entry.key);
      if (keys.length) await run(CHAT_CACHE, 'readwrite', (store) => keys.forEach((key) => store.delete(key)));
    }
    function clearUserData(userId) {
      return open().then((db) => new Promise((resolve, reject) => {
        const tx = db.transaction([MUTATIONS, CHAT_CACHE], 'readwrite');
        const mutations = tx.objectStore(MUTATIONS);
        const cache = tx.objectStore(CHAT_CACHE);
        const queued = mutations.getAll();
        const cached = cache.getAll();
        queued.onsuccess = () => queued.result
          .filter((item) => item.userId === Number(userId))
          .forEach((item) => mutations.delete(item.idempotencyKey));
        cached.onsuccess = () => cached.result
          .filter((item) => item.userId === Number(userId))
          .forEach((item) => cache.delete(item.key));
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('Offline data could not be cleared.'));
        tx.onabort = () => reject(tx.error || new Error('Offline data clearing was interrupted.'));
      }));
    }
    function markLogoutPending(userId) {
      return open().then((db) => new Promise((resolve, reject) => {
        const tx = db.transaction([METADATA, MUTATIONS, CHAT_CACHE], 'readwrite');
        const metadata = tx.objectStore(METADATA);
        const mutations = tx.objectStore(MUTATIONS);
        const cache = tx.objectStore(CHAT_CACHE);
        const queued = mutations.getAll();
        const cached = cache.getAll();
        metadata.put({ id: PENDING_LOGOUT_ID, userId: Number(userId), createdAt: new Date().toISOString() });
        queued.onsuccess = () => queued.result
          .filter((item) => item.userId === Number(userId))
          .forEach((item) => mutations.delete(item.idempotencyKey));
        cached.onsuccess = () => cached.result
          .filter((item) => item.userId === Number(userId))
          .forEach((item) => cache.delete(item.key));
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('Pending logout could not be saved.'));
        tx.onabort = () => reject(tx.error || new Error('Pending logout was interrupted.'));
      }));
    }
    const getPendingLogout = () => run(METADATA, 'readonly', (store) =>
      store.get(PENDING_LOGOUT_ID)).then((entry) => entry || null);
    const clearPendingLogout = () => run(METADATA, 'readwrite', (store) =>
      store.delete(PENDING_LOGOUT_ID));

    window.ecmsOffline = {
      add,
      list: async (userId) => orderOfflineMutations((await run(MUTATIONS, 'readonly', (store) => store.getAll()))
        .filter((item) => item.userId === Number(userId))),
      remove: (key) => run(MUTATIONS, 'readwrite', (store) => store.delete(key)),
      update: (key, patch) => run(MUTATIONS, 'readwrite', (store) => {
        const request = store.get(key);
        request.onsuccess = () => { if (request.result) store.put({ ...request.result, ...patch }); };
        return request;
      }),
      getChatChannels: (userId) => getChatCache(userId, 'channels'),
      putChatChannels: (userId, channels) => putChatCache(userId, 'channels', channels),
      getChatMessages: (userId, channelId) => getChatCache(userId, 'messages', channelId),
      putChatMessages,
      clearChatCache,
      clearUserData,
      markLogoutPending,
      getPendingLogout,
      clearPendingLogout,
      orderMutations: orderOfflineMutations,
      reconcileMessages: reconcileChatMessages,
    };
  })();
}
