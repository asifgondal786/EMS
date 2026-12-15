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
      '/': path.join(__dirname, 'session-snapshot-browser-page.html'),
      '/public/vault-crypto.js': path.join(root, 'public', 'vault-crypto.js'),
      '/public/vault-store.js': path.join(root, 'public', 'vault-store.js'),
      '/public/session-snapshot.js': path.join(root, 'public', 'session-snapshot.js'),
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
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') pageErrors.push(message.text());
    });
    await page.goto(`http://127.0.0.1:${address.port}`, { waitUntil: 'load' });
    assert.deepEqual(await page.evaluate(() => ({
      crypto: typeof EMSVaultCrypto,
      store: typeof EMSVaultStore,
      snapshot: typeof EMSSessionSnapshot,
    })), { crypto: 'object', store: 'object', snapshot: 'object' }, pageErrors.join('; '));

    const result = await page.evaluate(async () => {
      const suffix = crypto.randomUUID();
      const adapter = EMSVaultStore.createIndexedDbAdapter(`ecms-vault-session-${suffix}`);
      const store = EMSVaultStore.createVaultStore({ adapter, cryptoApi: EMSVaultCrypto });
      const manager = EMSSessionSnapshot.createSessionSnapshotManager({
        enabled: true,
        storage: sessionStorage,
        deviceStorage: localStorage,
        deviceId: 'browser-device',
        vaultStore: store,
      });
      const snapshot = {
        user: { id: 7, full_name: 'Browser User', role: 'staff', department_id: 3 },
        depts: [{ id: 3, code: 'TECH', name: 'Technical', name_ur: 'ٹیکنیکل', icon: '🔧' }],
        deptId: 3,
        savedAt: '2026-01-01T00:00:00.000Z',
      };
      sessionStorage.setItem('ecmsOfflineSession', JSON.stringify({ stale: true }));
      await store.enroll({ pin: '582941', userId: '7', deviceId: 'browser-device' });
      const beforeUnlock = await manager.save({ userId: '7', snapshot });
      const legacyBeforeUnlock = sessionStorage.getItem('ecmsOfflineSession');
      await store.unlock({ pin: '582941', userId: '7', deviceId: 'browser-device' });
      const saved = await manager.save({ userId: '7', snapshot });
      const restored = await manager.restore({ userId: '7' });
      const legacyAfterSave = sessionStorage.getItem('ecmsOfflineSession');
      const storageKeys = Object.keys(sessionStorage);
      await manager.clear({ userId: '7' });
      const cleared = await store.getSnapshot();
      return {
        beforeUnlock,
        legacyBeforeUnlock,
        saved,
        restored,
        legacyAfterSave,
        storageKeys,
        cleared,
      };
    });

    assert.equal(result.beforeUnlock.status, 'unavailable');
    assert.equal(result.legacyBeforeUnlock, null);
    assert.equal(result.saved.status, 'vault');
    assert.equal(result.restored.user.role, 'staff');
    assert.equal(result.legacyAfterSave, null);
    assert.equal(result.storageKeys.includes('ecmsOfflineSession'), false);
    assert.equal(result.cleared, null);
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

module.exports = { run };

if (require.main === module) {
  run()
    .then(() => console.log('PASS session snapshot real IndexedDB browser test'))
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}
