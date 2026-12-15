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
      '/': path.join(__dirname, 'vault-store-browser-page.html'),
      '/public/vault-crypto.js': path.join(root, 'public', 'vault-crypto.js'),
      '/public/vault-store.js': path.join(root, 'public', 'vault-store.js'),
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
    const loadedGlobals = await page.evaluate(() => ({
      crypto: typeof EMSVaultCrypto,
      store: typeof EMSVaultStore,
      scripts: [...document.scripts].map((script) => script.src),
    }));
    assert.deepEqual(loadedGlobals, {
      crypto: 'object',
      store: 'object',
      scripts: [
        `${baseUrl}/public/vault-crypto.js`,
        `${baseUrl}/public/vault-store.js`,
      ],
    }, `Vault browser fixture failed to load: ${pageErrors.join('; ')}`);
    const result = await page.evaluate(async () => {
      const databaseName = `ecms-vault-browser-${crypto.randomUUID()}`;
      const adapter = EMSVaultStore.createIndexedDbAdapter(databaseName);
      const store = EMSVaultStore.createVaultStore({ adapter, cryptoApi: EMSVaultCrypto });
      const bindings = { userId: 'browser-user', deviceId: 'browser-device' };
      await store.enroll({
        ...bindings,
        pin: '582941',
        retentionDays: 7,
        outbox: new TextEncoder().encode('browser-outbox'),
      });
      const initialStatus = await store.getStatus(bindings);
      const unlocked = await store.unlock({ ...bindings, pin: '582941' });
      await store.putOutbox(new TextEncoder().encode('browser-outbox-updated'));
      const outbox = await store.getOutbox();
      await store.lock();

      const reopened = EMSVaultStore.createVaultStore({
        adapter: EMSVaultStore.createIndexedDbAdapter(databaseName),
        cryptoApi: EMSVaultCrypto,
      });
      const reopenedStatus = await reopened.getStatus(bindings);
      const reopenedUnlock = await reopened.unlock({ ...bindings, pin: '582941' });
      const reopenedOutbox = await reopened.getOutbox();
      return {
        initialStatus,
        unlocked,
        outbox: new TextDecoder().decode(outbox),
        reopenedStatus,
        reopenedUnlock,
        reopenedOutbox: new TextDecoder().decode(reopenedOutbox),
      };
    });
    assert.equal(result.initialStatus.status, 'vault_locked');
    assert.equal(result.unlocked.status, 'vault_unlocked');
    assert.equal(result.outbox, 'browser-outbox-updated');
    assert.equal(result.reopenedStatus.status, 'vault_locked');
    assert.equal(result.reopenedUnlock.status, 'vault_unlocked');
    assert.equal(result.reopenedOutbox, 'browser-outbox-updated');
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

module.exports = { run };

if (require.main === module) {
  run()
    .then(() => console.log('PASS vault store real IndexedDB browser test'))
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}
