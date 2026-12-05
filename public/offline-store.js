/* Per-user IndexedDB outbox. Authentication tokens are never stored here. */
'use strict';
(() => {
  const DB_NAME = 'ecms-offline';
  const STORE = 'mutations';
  let opening;
  function open() {
    if (!('indexedDB' in window)) return Promise.reject(new Error('Offline storage is unavailable in this browser.'));
    if (!opening) opening = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'idempotencyKey' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Could not open offline storage.'));
      request.onblocked = () => reject(new Error('Offline storage upgrade is blocked by another open tab.'));
    });
    return opening;
  }
  function run(mode, action) {
    return open().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const store = tx.objectStore(STORE);
      let result;
      try { result = action(store); } catch (error) { reject(error); return; }
      tx.oncomplete = () => resolve(result && 'result' in result ? result.result : undefined);
      tx.onerror = () => reject(tx.error || new Error('Offline storage failed.'));
      tx.onabort = () => reject(tx.error || new Error('Offline storage was interrupted.'));
    }));
  }
  const list = async (userId) => (await run('readonly', (store) => store.getAll()))
    .filter((item) => item.userId === Number(userId))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  window.ecmsOffline = {
    add: (item) => run('readwrite', (store) => store.put(item)),
    list,
    remove: (key) => run('readwrite', (store) => store.delete(key)),
    update: (key, patch) => run('readwrite', (store) => {
      const request = store.get(key);
      request.onsuccess = () => { if (request.result) store.put({ ...request.result, ...patch }); };
      return request;
    }),
  };
})();
