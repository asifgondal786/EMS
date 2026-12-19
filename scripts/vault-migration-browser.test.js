'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');

function contentType(file) {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8';
  if (file.endsWith('.js')) return 'text/javascript; charset=utf-8';
  return 'application/octet-stream';
}

async function run() {
  const server = http.createServer((request, response) => {
    const routes = {
      '/': path.join(__dirname, 'vault-migration-browser-page.html'),
      '/public/vault-crypto.js': path.join(root, 'public', 'vault-crypto.js'),
      '/public/vault-store.js': path.join(root, 'public', 'vault-store.js'),
      '/public/vault-migration.js': path.join(root, 'public', 'vault-migration.js'),
    };
    const file = routes[new URL(request.url, 'http://127.0.0.1').pathname];
    if (!file) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': contentType(file) });
    fs.createReadStream(file).pipe(response);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext();
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') pageErrors.push(message.text());
    });
    await page.goto(baseUrl, { waitUntil: 'load' });
    assert.deepEqual(await page.evaluate(() => ({
      crypto: typeof EMSVaultCrypto,
      store: typeof EMSVaultStore,
      migration: typeof EMSVaultMigration,
    })), { crypto: 'object', store: 'object', migration: 'object' }, pageErrors.join('; '));

    const result = await page.evaluate(async () => {
      const suffix = crypto.randomUUID();
      const legacyDbName = `ecms-offline-migration-${suffix}`;
      const vaultDbName = `ecms-vault-migration-${suffix}`;
      const legacyDb = await new Promise((resolve, reject) => {
        const request = indexedDB.open(legacyDbName, 2);
        request.onupgradeneeded = () => {
          request.result.createObjectStore('mutations', { keyPath: 'idempotencyKey' });
          request.result.createObjectStore('chat_cache', { keyPath: 'key' });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const transaction = legacyDb.transaction(['mutations', 'chat_cache'], 'readwrite');
      const mutations = transaction.objectStore('mutations');
      mutations.put({ idempotencyKey: 'm-1', userId: 7, sequence: 1, body: 'first' });
      mutations.put({ idempotencyKey: 'm-2', userId: 7, sequence: 2, body: 'second' });
      transaction.objectStore('chat_cache').put({
        key: '7:messages:3',
        userId: 7,
        type: 'messages',
        channelId: 3,
        value: [{ id: 41, body: 'cached' }],
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
      await new Promise((resolve, reject) => {
        transaction.oncomplete = resolve;
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
      });

      const legacyAdapter = EMSVaultMigration.createLegacyIndexedDbAdapter(legacyDbName);
      const vaultAdapter = EMSVaultStore.createIndexedDbAdapter(vaultDbName);
      const options = {
        enabled: true,
        pin: '582941',
        userId: '7',
        deviceId: 'browser-device',
        retentionDays: 7,
        legacyAdapter,
        vaultAdapter,
        cryptoApi: EMSVaultCrypto,
        vaultStoreApi: EMSVaultStore,
      };
      const migrated = await EMSVaultMigration.migrateLegacyData(options);
      const remaining = await legacyAdapter.snapshot('7');
      const store = EMSVaultStore.createVaultStore({ adapter: vaultAdapter, cryptoApi: EMSVaultCrypto });
      await store.unlock({ pin: '582941', userId: '7', deviceId: 'browser-device' });
      const outbox = JSON.parse(new TextDecoder().decode(await store.getOutbox()));
      const rerun = await EMSVaultMigration.migrateLegacyData(options);
      const scopedDbName = `ecms-offline-scoped-${crypto.randomUUID()}`;
      const scopedDb = await new Promise((resolve, reject) => {
        const request = indexedDB.open(scopedDbName, 2);
        request.onupgradeneeded = () => {
          request.result.createObjectStore('mutations', { keyPath: 'idempotencyKey' });
          request.result.createObjectStore('chat_cache', { keyPath: 'key' });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const scopedTx = scopedDb.transaction(['mutations', 'chat_cache'], 'readwrite');
      const scopedMutations = scopedTx.objectStore('mutations');
      scopedMutations.put({ idempotencyKey: 'm-snapshot', userId: 7, sequence: 1, body: 'old' });
      scopedMutations.put({ idempotencyKey: 'm-delete', userId: 7, sequence: 0, body: 'unchanged-delete-me' });
      scopedMutations.put({ idempotencyKey: 'm-delete', userId: 7, sequence: 0, body: 'unchanged-delete-me' });
      scopedTx.objectStore('chat_cache').put({
        key: '7:messages:3',
        userId: 7,
        value: [{ id: 41, body: 'old-cache' }],
      });
      await new Promise((resolve, reject) => {
        scopedTx.oncomplete = resolve;
        scopedTx.onerror = () => reject(scopedTx.error);
        scopedTx.onabort = () => reject(scopedTx.error);
      });
      const scopedAdapter = EMSVaultMigration.createLegacyIndexedDbAdapter(scopedDbName);
      const scopedSnapshot = await scopedAdapter.snapshot('7');
      const addNew = scopedDb.transaction(['mutations'], 'readwrite');
      addNew.objectStore('mutations').put({ idempotencyKey: 'm-new', userId: 7, sequence: 2, body: 'new-after-snapshot' });
      await new Promise((resolve, reject) => {
        addNew.oncomplete = resolve;
        addNew.onerror = () => reject(addNew.error);
        addNew.onabort = () => reject(addNew.error);
      });
      const changedMutations = scopedDb.transaction(['mutations'], 'readwrite');
      changedMutations.objectStore('mutations').put({ idempotencyKey: 'm-snapshot', userId: 7, sequence: 1, body: 'changed-after-snapshot' });
      await new Promise((resolve, reject) => {
        changedMutations.oncomplete = resolve;
        changedMutations.onerror = () => reject(changedMutations.error);
        changedMutations.onabort = () => reject(changedMutations.error);
      });
      const changedCache = scopedDb.transaction(['chat_cache'], 'readwrite');
      changedCache.objectStore('chat_cache').put({
        key: '7:messages:3',
        userId: 7,
        value: [{ id: 41, body: 'changed-cache-after-snapshot' }],
      });
      await new Promise((resolve, reject) => {
        changedCache.oncomplete = resolve;
        changedCache.onerror = () => reject(changedCache.error);
        changedCache.onabort = () => reject(changedCache.error);
      });
      await scopedAdapter.deleteUserRecords('7', scopedSnapshot);
      const scopedRemaining = await scopedAdapter.snapshot('7');
      return {
        migrated,
        remaining,
        outbox,
        rerun,
        scopedRemaining,
      };
    });

    assert.deepEqual(result.migrated, { status: 'completed', migratedMessages: 2, migratedCacheRecords: 1 });
    assert.deepEqual(result.remaining, { formatVersion: 1, userId: '7', mutations: [], chatCache: [] });
    assert.deepEqual(result.outbox.map((item) => item.idempotencyKey), ['m-1', 'm-2']);
    assert.deepEqual(result.outbox.map((item) => item.sequence), [1, 2]);
    assert.deepEqual(result.rerun, { status: 'completed', migratedMessages: 0, migratedCacheRecords: 0 });
    assert.deepEqual(result.scopedRemaining.mutations.map((item) => item.idempotencyKey).sort(), ['m-new', 'm-snapshot']);
    assert.equal(result.scopedRemaining.mutations.some((item) => item.idempotencyKey === 'm-delete'), false,
      'An unchanged record from the migration snapshot must be deleted by scoped cleanup.');
    assert.deepEqual(result.scopedRemaining.chatCache.map((item) => item.key), ['7:messages:3']);
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

module.exports = { run };

if (require.main === module) {
  run()
    .then(() => console.log('PASS vault migration real IndexedDB browser test'))
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}
