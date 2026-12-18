'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');

const root = path.resolve(__dirname, '..');
const port = String(process.env.PORT || '3240');
const parsedPort = Number(port);
if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
  throw new Error('PORT must be a valid TCP port.');
}

const dbFile = path.resolve(process.env.ECMS_UI_TEST_DB_FILE
  || path.join(os.tmpdir(), `ecms-ui-smoke-${process.pid}.db`));
const workDir = path.dirname(dbFile);
const privateMediaDir = path.join(workDir, `ecms-ui-smoke-media-${process.pid}`);
const privateDocumentDir = path.join(workDir, `ecms-ui-smoke-documents-${process.pid}`);
const privateFieldFileDir = path.join(workDir, `ecms-ui-smoke-field-files-${process.pid}`);
const envGuard = path.join(__dirname, 'ui-test-preload.js');
const redactions = [];

function seedCredentials(username) {
  const seed = fs.readFileSync(path.join(root, 'server', 'seed.js'), 'utf8');
  const defaultPassword = seed.match(/const addUser = \(username, name, role, code, tradeName, pw = ['"]([^'"]+)['"]\)/);
  const escapedUsername = username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const callPattern = new RegExp(`^\\s*addUser\\(\\s*(['"])${escapedUsername}\\1\\s*,`);
  const call = seed.split(/\r?\n/).find((line) => callPattern.test(line));
  const headAccount = username.match(/^([a-z0-9]+)\.head$/i);
  const departments = seed.match(/const DEPARTMENTS = \[([\s\S]*?)^\];/m);
  const headGenerator = seed.match(/for \(const \[code\] of DEPARTMENTS\) addUser\(code\.toLowerCase\(\) \+ (['"])([^'"]+)\1, `Head of \$\{code\}`, (['"])([^'"]+)\3, code\);/);
  const generatedHead = headAccount && departments && headGenerator
    && headGenerator[2] === '.head' && headGenerator[4] === 'head'
    && new RegExp(`['"]${headAccount[1]}['"]`, 'i').test(departments[1]);
  if (!defaultPassword || (!call && !generatedHead)) throw new Error('Could not read the required local demo account from server/seed.js.');
  const explicitPassword = call && call.match(/,\s*(['"])([^'"]+)\1\s*\)\s*;?\s*$/);
  const password = explicitPassword ? explicitPassword[2] : defaultPassword[1];
  redactions.push(password);
  return { username, password };
}

const owner = seedCredentials('owner');
const departmentHead = seedCredentials('tech.head');
const ssrHead = seedCredentials('ssr.head');
const vehicularHead = seedCredentials('veh.head');
const auditor = seedCredentials('auditor');

function redact(value) {
  let text = String(value);
  for (const secret of redactions) {
    if (secret) text = text.split(secret).join('[redacted]');
  }
  return text;
}

function serverEnvironment(databasePath = dbFile, serverPort = port) {
  const env = {
    PATH: process.env.PATH || '',
    SystemRoot: process.env.SystemRoot || '',
    TEMP: process.env.TEMP || os.tmpdir(),
    TMP: process.env.TMP || os.tmpdir(),
    HOME: os.homedir(),
    NODE_ENV: 'test',
    DB_BACKEND: 'sqlite',
    DB_FILE: databasePath,
    DATABASE_URL: '',
    SUPABASE_URL: '',
    SUPABASE_SERVICE_ROLE_KEY: '',
    SUPABASE_ANON_KEY: '',
    TRACCAR_URL: '',
    TRACCAR_TOKEN: '',
    TRACCAR_SYNC_WORKER_ENABLED: '',
    TRACCAR_SYNC_WORKER_INTERVAL_MS: '',
    JWT_SECRET: crypto.randomBytes(32).toString('hex'),
    PORT: serverPort,
    PRIVATE_MEDIA_DIR: privateMediaDir,
    PRIVATE_DOCUMENT_DIR: privateDocumentDir,
    PRIVATE_FIELD_FILE_DIR: privateFieldFileDir,
    ECMS_NOTIFICATION_ADAPTER: 'mock',
    ECMS_TEST_VOICE_STORAGE: process.env.ECMS_TEST_VOICE_STORAGE === 'memory' ? 'memory' : '',
    ECMS_TEST_FIELD_FILE_STORAGE: process.env.ECMS_TEST_FIELD_FILE_STORAGE === 'memory' ? 'memory' : '',
  };
  if (process.env.ECMS_TEST_VERCEL === '1') {
    env.VERCEL = '1';
    env.ALLOW_DEMO_SEED = '1';
  }
  if (process.env.ECMS_BROWSER_EXECUTABLE_PATH) {
    env.ECMS_BROWSER_EXECUTABLE_PATH = process.env.ECMS_BROWSER_EXECUTABLE_PATH;
  }
  return env;
}

function startServer(databasePath = dbFile, serverPort = port) {
  const childCode = [
    "const { start, installStandaloneShutdown } = require('./server');",
    "start(Number(process.env.PORT || 3240)).then(installStandaloneShutdown).catch((error) => {",
    "  console.error('UI test server failed to start:', error.name || 'Error');",
    '  process.exitCode = 1;',
    '});',
  ].join('\n');
  const child = spawn(process.execPath, ['--require', envGuard, '-e', childCode], {
    cwd: root,
    env: serverEnvironment(databasePath, serverPort),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let output = '';
  let ready = false;
  let readyResolve;
  let readyReject;
  const readyPromise = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  const onOutput = (chunk) => {
    output = (output + chunk.toString()).slice(-8000);
    const match = output.match(/ECMS running on http:\/\/localhost:(\d+)/);
    if (match && !ready) {
      ready = true;
      readyResolve(Number(match[1]));
    }
  };
  child.stdout.on('data', onOutput);
  child.stderr.on('data', onOutput);
  child.once('error', () => readyReject(new Error('Could not start the disposable UI test server.')));
  child.once('exit', (code) => {
    if (!ready) readyReject(new Error(`Disposable UI test server exited before listening (code ${code}).`));
  });
  return { child, readyPromise };
}

function initializeAdminOnlyDatabase() {
  const setupCode = [
    "const { db, now } = require('./server/db');",
    "const bcrypt = require('bcryptjs');",
    "const department = db.prepare('INSERT INTO departments (code,name,icon) VALUES (?,?,?)').run('HQ','Admin','🏢');",
    "db.prepare('INSERT INTO channels (department_id,name) VALUES (?,?)').run(department.lastInsertRowid,'admin-board');",
    "db.prepare('INSERT INTO users (username,password_hash,full_name,role,department_id,created_at) VALUES (?,?,?,?,?,?)')",
    "  .run('owner',bcrypt.hashSync(process.env.ECMS_TEST_OWNER_PASSWORD,10),'Test Owner','owner',department.lastInsertRowid,now());",
    'db.close();',
  ].join('\n');
  const result = spawnSync(process.execPath, ['--require', envGuard, '-e', setupCode], {
    cwd: root,
    env: { ...serverEnvironment(), ECMS_TEST_OWNER_PASSWORD: owner.password },
    stdio: 'ignore',
  });
  if (result.status !== 0) throw new Error('Could not initialize the Admin-only UI test database.');
}

async function stopServer(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve, reject) => {
    child.once('exit', resolve);
    if (!child.kill('SIGTERM')) {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else reject(new Error('Could not stop the disposable UI test server process.'));
    }
  });
}

async function cleanTestFiles() {
  for (const file of [
    dbFile,
    `${dbFile}-wal`,
    `${dbFile}-shm`,
    privateMediaDir,
    privateDocumentDir,
    privateFieldFileDir,
  ]) {
    await fs.promises.rm(file, { recursive: true, force: true });
  }
}

async function main() {
  let child;
  let browser;
  let context;
  const startedAt = Date.now();
  await fs.promises.mkdir(workDir, { recursive: true });
  await cleanTestFiles();

  try {
    const server = startServer();
    child = server.child;
    const actualPort = await server.readyPromise;
    if (parsedPort !== 0) assert.equal(actualPort, parsedPort, 'UI server did not use PORT.');
    console.log(`Disposable UI server PID: ${child.pid}`);

    const fixtureDb = new Database(dbFile);
    try {
      const tech = fixtureDb.prepare("SELECT id FROM departments WHERE code='TECH'").get();
      const auditorUser = fixtureDb.prepare("SELECT id FROM users WHERE username='auditor'").get();
      assert(tech && auditorUser, 'UI picker fixture could not find the seeded Technical department and auditor.');
      fixtureDb.prepare('UPDATE users SET department_id=? WHERE id=?').run(tech.id, auditorUser.id);
    } finally { fixtureDb.close(); }

    const { chromium } = require('playwright');
    const executablePath = process.env.ECMS_BROWSER_EXECUTABLE_PATH
      ? path.resolve(process.env.ECMS_BROWSER_EXECUTABLE_PATH)
      : chromium.executablePath();
    if (!fs.existsSync(executablePath)) {
      throw new Error('Chromium executable not found; set ECMS_BROWSER_EXECUTABLE_PATH or install Playwright Chromium.');
    }
    browser = await chromium.launch({
      executablePath,
      headless: process.env.CI === '1',
    });
    context = await browser.newContext({
      viewport: { width: 380, height: 844 },
      serviceWorkers: 'block',
    });
    const page = await context.newPage();
    const baseUrl = `http://127.0.0.1:${actualPort}`;
    const browserIssues = new Map();
    const unauthorizedResponses = [];
    let activeScreen = 'startup';
    let expectedVoiceUnavailablePath = null;
    async function openMobileMenu(targetPage) {
      await targetPage.locator('#menu').click();
      await targetPage.locator('#side.open').waitFor({ state: 'visible' });
      await targetPage.waitForFunction(() => {
        const menu = document.querySelector('#side');
        const bounds = menu?.getBoundingClientRect();
        return Boolean(menu?.classList.contains('open') && bounds
          && bounds.left >= 0 && bounds.right <= window.innerWidth);
      });
    }
    const issuesFor = (screen) => {
      if (!browserIssues.has(screen)) browserIssues.set(screen, []);
      return browserIssues.get(screen);
    };
    page.on('console', (message) => {
      if (message.type() !== 'error') return;
      if (['login', 'owner logout'].includes(activeScreen)
        && /Failed to load resource:.*status of 401 \(Unauthorized\)/i.test(message.text())) return;
      if (expectedVoiceUnavailablePath
        && /Failed to load resource:.*status of 503 \(Service Unavailable\)/i.test(message.text())) return;
      issuesFor(activeScreen).push(`console: ${redact(message.text())}`);
    });
    page.on('response', (response) => {
      if (response.status() >= 500) {
        const responsePath = new URL(response.url()).pathname;
        const expectedVoiceUnavailable = response.status() === 503
          && response.request().method() === 'POST'
          && responsePath === expectedVoiceUnavailablePath;
        if (!expectedVoiceUnavailable) {
          issuesFor(activeScreen).push(`HTTP ${response.status()} ${response.request().method()} ${responsePath}`);
        }
      }
      if (response.status() !== 401) return;
      unauthorizedResponses.push({
        screen: activeScreen,
        method: response.request().method(),
        path: new URL(response.url()).pathname,
      });
    });
    page.on('pageerror', (error) => {
      issuesFor(activeScreen).push(`page error: ${redact(error.message)}`);
    });
    page.on('crash', () => issuesFor(activeScreen).push('page crashed'));

    async function checkScreen(label, issueStart) {
      assert.equal(page.isClosed(), false, `${label} closed unexpectedly.`);
      const currentIssues = issuesFor(label).slice(issueStart);
      assert.equal(currentIssues.length, 0, `${label} had browser errors: ${currentIssues.join('; ')}`);
      const routeError = await page.locator('#view > [data-route-generation]').evaluate((rootElement) => {
        const first = rootElement.firstElementChild;
        return Boolean(first && first.classList.contains('card') && first.textContent.trim().startsWith('⚠️'));
      }).catch(() => false);
      if (routeError) throw new Error(`${label} rendered an application error card.`);
    }

    async function checkMobileLayout(label, expectedHeading) {
      const layout = await page.evaluate(() => ({
        viewport: window.innerWidth,
        document: document.documentElement.scrollWidth,
        direction: document.body.dir,
        clipped: [...document.querySelectorAll('#view *')].filter((element) => {
          if (element.children.length || !element.textContent.trim()) return false;
          const style = getComputedStyle(element);
          if (!['hidden', 'clip'].includes(style.overflowX) && !['hidden', 'clip'].includes(style.overflowY)
            && style.textOverflow !== 'ellipsis') return false;
          return element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1;
        }).map((element) => element.textContent.trim().slice(0, 80)),
      }));
      assert.equal(layout.viewport, 380, `${label} was not measured at 380px.`);
      assert.ok(layout.document <= layout.viewport, `${label} overflows horizontally at 380px.`);
      assert.deepEqual(layout.clipped, [], `${label} has clipped text: ${layout.clipped.join(' | ')}`);
      if (expectedHeading) {
        assert.ok(await page.locator('#view').innerText().then((text) => text.includes(expectedHeading)),
          `${label} did not render the expected Urdu label "${expectedHeading}".`);
      }
    }

    async function waitForView(href) {
      await page.waitForFunction((expected) => window.location.hash === expected, href);
      await page.locator('#view > [data-route-generation] > *').first().waitFor({ state: 'visible' });
    }

    async function openRoute(label, href) {
      activeScreen = label;
      const issueStart = issuesFor(label).length;
      const link = page.locator(`#side a[href="${href}"]`);
      await link.waitFor({ state: 'visible' });
      await link.click();
      await waitForView(href);
      await checkScreen(label, issueStart);
    }

    async function switchDepartment(name) {
      const option = page.locator('#deptsel option').filter({ hasText: name }).first();
      const id = await option.getAttribute('value');
      const configResponse = page.waitForResponse((response) =>
        new URL(response.url()).pathname === `/api/departments/${id}/config` && response.status() === 200);
      await page.locator('#deptsel').selectOption(id);
      await configResponse;
      await page.locator('.title').filter({ hasText: name }).waitFor({ state: 'visible' });
    }

    activeScreen = 'login';
    let issueStart = issuesFor(activeScreen).length;
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    const loginForm = page.locator('#lf');
    await loginForm.waitFor({ state: 'visible' });
    assert.equal(await page.getByLabel('Username').count(), 1, 'Login username field is missing.');
    assert.equal(await page.locator('#login-username').getAttribute('autocapitalize'), 'off',
      'Login username capitalization is not disabled.');
    assert.equal(await page.locator('#login-username').getAttribute('autocorrect'), 'off',
      'Login username autocorrect is not disabled.');
    assert.equal(await page.locator('#login-username').getAttribute('spellcheck'), 'false',
      'Login username spellcheck is not disabled.');
    assert.equal(await page.getByLabel('Password').count(), 1, 'Login password field is missing.');
    const loginOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(loginOverflow, false, 'Login page overflows horizontally at 380px.');

    const invalidPassword = crypto.randomBytes(16).toString('hex');
    redactions.push(invalidPassword);
    await page.getByLabel('Username').fill(owner.username);
    await page.getByLabel('Password').fill(invalidPassword);
    await page.getByRole('button', { name: 'Log in', exact: true }).click();
    await page.locator('.toast.err').last().waitFor({ state: 'visible' });
    assert.match(await page.locator('.toast.err').last().innerText(), /Wrong username or password/i,
      'Online invalid password no longer shows the credentials error.');
    assert.equal(await loginForm.isVisible(), true, 'Invalid login removed the login form.');
    await page.getByLabel('Password').fill(owner.password);
    await page.getByRole('button', { name: 'Log in', exact: true }).click();
    await page.locator('#side').waitFor({ state: 'visible' });
    await page.locator('#view > [data-route-generation] > *').first().waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => Boolean(sessionStorage.getItem('ecmsOfflineSession'))), true,
      'Default-off session snapshot regression changed legacy sessionStorage behavior.');
    const login401s = unauthorizedResponses.filter((response) => response.screen === 'login');
    assert.equal(login401s.length, 2, 'Login flow did not produce only the expected unauthenticated and invalid-password responses.');
    assert.ok(login401s.some((response) => response.method === 'POST' && response.path === '/api/auth/refresh'));
    assert.ok(login401s.some((response) => response.method === 'POST' && response.path === '/api/auth/login'));
    await checkScreen('login', issueStart);
    console.log('PASS login form, invalid-password feedback, and seeded owner sign-in');

    activeScreen = 'mobile dashboard';
    issueStart = issuesFor(activeScreen).length;
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false,
      'Dashboard overflows horizontally at 380px.');
    await page.locator('#menu').click();
    await page.locator('#side.open').waitFor({ state: 'visible' });
    await page.getByRole('link', { name: 'My Day' }).click();
    await waitForView('#/my');
    await page.waitForFunction(() => !document.querySelector('#side')?.classList.contains('open'));
    await checkScreen('mobile dashboard', issueStart);
    await page.setViewportSize({ width: 1360, height: 900 });
    console.log('PASS 380px dashboard layout and mobile sidebar navigation');

    const ownerRoutes = [
      ['My Day', '#/my'],
      ['Live Dashboard', '#/live'],
      ['Tasks', '#/tasks'],
      ['Fault Tickets', '#/tickets'],
      ['Supply & Indents', '#/supply'],
      ['Chat Boards', '#/chat'],
      ['Attendance', '#/attendance'],
      ['Notifications', '#/notifications'],
      ['Biometric devices', '#/biometric'],
      ['Shift roster', '#/roster'],
      ['Leave requests', '#/leave'],
      ['End-of-Day', '#/eod'],
      ['Setup', '#/admin'],
    ];
    for (const [label, href] of ownerRoutes) {
      if (href === '#/supply') await switchDepartment('Supply, Store & Logistics');
      activeScreen = `owner ${label}`;
      const before = issuesFor(activeScreen).length;
      const link = page.getByRole('link', { name: label });
      await link.waitFor({ state: 'visible' });
      await link.click();
      await waitForView(href);
      await checkScreen(`owner ${label}`, before);
      if (href === '#/notifications') {
        await page.getByText('Local/test-only mock. No SMS or WhatsApp messages are sent.').waitFor({ state: 'visible' });
        assert.equal(await page.locator('#notification-enabled').isChecked(), false,
          'Notifications should remain off by default.');
        assert.equal(await page.locator('.notification-template').count(), 2,
          'Owner cannot manage both localized test templates.');
        await page.setViewportSize({ width: 380, height: 800 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false,
          'Notification management overflows at 380px.');
        await page.setViewportSize({ width: 1360, height: 900 });
      }
      if (href === '#/biometric') {
        await page.getByText('Mock adapter only. It accepts synthetic attendance events; no fingerprint or face data is collected or stored.').waitFor({ state: 'visible' });
        assert.equal(await page.getByRole('button', { name: 'Add mock device' }).count(), 1,
          'Owner cannot configure a mock attendance device.');
        await page.setViewportSize({ width: 380, height: 800 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false,
          'Biometric device setup overflows at 380px.');
        await page.setViewportSize({ width: 1360, height: 900 });
      }
      if (href === '#/my' || href === '#/tasks') {
        const createTask = page.getByRole('button', { name: /New task/i });
        await createTask.waitFor({ state: 'visible' });
        assert.equal(await createTask.isEnabled(), true, `Owner cannot create tasks from ${label}.`);
        if (href === '#/tasks') {
          await createTask.click();
          const assigneePicker = page.locator('#ntf select[name="assignee_id"]');
          await assigneePicker.waitFor({ state: 'visible' });
          assert.equal((await assigneePicker.locator('option').allTextContents()).includes('Internal Auditor'), false,
            'New task picker includes the seeded auditor.');
          await page.getByRole('button', { name: 'Close' }).click();
          await assigneePicker.waitFor({ state: 'detached' });
        }
      }
      if (href === '#/chat') {
        const chatIssueStart = issuesFor('owner Chat Boards').length;
        const technicalBoard = page.locator('.chlist a[data-c]').filter({ hasText: 'Technical' });
        await technicalBoard.waitFor({ state: 'visible' });
        await technicalBoard.click();
        const voiceButton = page.locator('#voice-note');
        await voiceButton.waitFor({ state: 'visible' });
        if (process.env.ECMS_TEST_VERCEL === '1') {
          const voiceCapability = await page.evaluate(async () => {
            const response = await fetch('/api/chat/attachments/capability', {
              headers: { Authorization: `Bearer ${sessionStorage.getItem('ecmsToken')}` },
            });
            return response.json();
          });
          assert.equal(voiceCapability.voiceNotesEnabled, process.env.ECMS_TEST_VOICE_STORAGE === 'memory');
          assert.equal(await voiceButton.isDisabled(), process.env.ECMS_TEST_VOICE_STORAGE !== 'memory',
            'Voice note control did not match the Vercel storage capability.');
          if (process.env.ECMS_TEST_VOICE_STORAGE === 'memory') {
            await page.getByText('Chat attachments are not available yet.').waitFor({ state: 'visible' });
          } else {
            await page.getByText('Voice notes need the private storage bucket and server configuration.').waitFor({ state: 'visible' });
            await page.getByText('Chat attachments are not available yet.').waitFor({ state: 'visible' });
          }
          const ownerUser = await page.evaluate(async () => {
            const response = await fetch('/api/me', {
              headers: { Authorization: `Bearer ${sessionStorage.getItem('ecmsToken')}` },
            });
            return response.json();
          });
          const channelId = Number(await technicalBoard.getAttribute('data-c'));
          const initialQueueCount = await page.evaluate(async (userId) => (await window.ecmsOffline.list(userId)).length, ownerUser.id);
          if (process.env.ECMS_TEST_VOICE_STORAGE === 'memory') {
            const playback = await page.evaluate(async (channelId) => {
              const headers = { Authorization: `Bearer ${sessionStorage.getItem('ecmsToken')}` };
              const sent = await fetch(`/api/channels/${channelId}/voice-notes`, {
                method: 'POST',
                headers: { ...headers, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  mime: 'audio/webm',
                  dataUrl: 'data:audio/webm;base64,GkXfo4Q=',
                  client_id: crypto.randomUUID(),
                }),
              });
              const message = await sent.json();
              if (!sent.ok) return { status: sent.status, error: message.error };
              const voiceId = message.body.slice('voice-note:'.length);
              const audio = await fetch(`/api/channels/${channelId}/voice-notes/${voiceId}`, { headers });
              const messages = await fetch(`/api/channels/${channelId}/messages`, { headers }).then((response) => response.json());
              return {
                status: sent.status,
                playbackStatus: audio.status,
                mime: audio.headers.get('content-type'),
                bytes: Array.from(new Uint8Array(await audio.arrayBuffer())),
                storageKeyExposed: Object.prototype.hasOwnProperty.call(message, 'voice_storage_key')
                  || messages.some((item) => Object.prototype.hasOwnProperty.call(item, 'voice_storage_key')),
              };
            }, channelId);
            assert.equal(playback.status, 201, playback.error);
            assert.equal(playback.playbackStatus, 200);
            assert.match(playback.mime, /audio\/webm/);
            assert.deepEqual(playback.bytes, [0x1a, 0x45, 0xdf, 0xa3]);
            assert.equal(playback.storageKeyExposed, false);
          } else {
            await page.evaluate(() => document.querySelector('#voice-note').click());
            assert.equal(await page.evaluate(async (userId) => (await window.ecmsOffline.list(userId)).length, ownerUser.id),
              initialQueueCount, 'Disabled voice note control added an outbox item.');

            const clientId = crypto.randomUUID();
            const idempotencyKey = crypto.randomUUID();
            await page.evaluate(({ userId, channelId, clientId, idempotencyKey }) => window.ecmsOffline.add({
              idempotencyKey,
              userId,
              method: 'POST',
              url: `/channels/${channelId}/voice-notes`,
              body: {
                mime: 'audio/webm',
                dataUrl: 'data:audio/webm;base64,GkXfo4Q=',
                client_id: clientId,
                client_created_at: new Date().toISOString(),
              },
              channelId,
              clientId,
              createdAt: new Date().toISOString(),
              status: 'pending',
            }), { userId: ownerUser.id, channelId, clientId, idempotencyKey });
            await technicalBoard.click();
            const pendingVoice = page.locator(`.msg[data-id="pending-${clientId}"]`);
            await pendingVoice.waitFor({ state: 'visible' });
            const unavailableVoiceResponse = page.waitForResponse((response) =>
              new URL(response.url()).pathname === `/api/channels/${channelId}/voice-notes`
              && response.request().method() === 'POST');
            expectedVoiceUnavailablePath = `/api/channels/${channelId}/voice-notes`;
            await page.locator('#sync-status').click();
            const unavailableVoice = await unavailableVoiceResponse;
            assert.equal(unavailableVoice.status(), 503);
            assert.equal((await unavailableVoice.json()).code, 'voice_notes_unavailable');
            expectedVoiceUnavailablePath = null;
            await pendingVoice.locator('[data-retry]').waitFor({ state: 'detached' });
            const discardPendingVoice = pendingVoice.locator('[data-discard]');
            await discardPendingVoice.click();
            await pendingVoice.waitFor({ state: 'detached' });
            assert.equal(await page.evaluate(async (userId) => (await window.ecmsOffline.list(userId)).length, ownerUser.id),
              initialQueueCount, 'Discard did not remove the pre-existing unavailable voice note.');
          }
        } else {
          assert.equal(await voiceButton.isEnabled(), true, 'Writable local media storage did not preserve voice note availability.');
        }
        const messageKind = page.locator('#cf select[name="kind"]');
        await messageKind.waitFor({ state: 'visible' });
        await messageKind.selectOption('task');
        const assigneePicker = page.locator('#asg');
        await assigneePicker.waitFor({ state: 'visible' });
        assert.equal((await assigneePicker.locator('option').allTextContents()).includes('Internal Auditor'), false,
          'Chat task picker includes the seeded auditor.');
        await checkScreen('owner Chat Boards', chatIssueStart);
      }
      if (href === '#/admin') {
        await page.locator('#offline-pin-policy-panel').waitFor({ state: 'visible' });
        await page.locator('#field-file-orphan-report').waitFor({ state: 'visible' });
        await page.getByText('Dry-run report only. No files are deleted.').waitFor({ state: 'visible' });
        assert.equal(await page.locator('#offline-pin-policy-form [name="enabled"]').isChecked(), false,
          'Offline PIN policy must be disabled by default.');
        assert.equal(await page.locator('#offline-pin-policy-form [name="max_age_days"]').inputValue(), '7',
          'Offline PIN policy must default to seven days of retention.');
        await page.locator('.setup-checklist-item').first().waitFor({ state: 'visible' });
        assert.equal(await page.locator('.setup-checklist-item').count(), 4,
          'Owner Setup checklist did not list department, camera, camera and employee setup states.');
        assert.equal(await page.locator('#industry-template-card').isVisible(), false,
          'Advanced industry templates are visible in the default department Setup view.');
        await page.locator('#toggle-setup-sections').click();
        await page.locator('#industry-template-card').waitFor({ state: 'visible' });
        await page.locator('#toggle-setup-sections').click();
        await page.locator('#industry-template-card').waitFor({ state: 'hidden' });
        assert.equal(await page.locator('#search-button').count(), 1, 'Owner search button is missing.');
        await page.keyboard.press('Control+K');
        await page.locator('#global-search').waitFor({ state: 'visible' });
        await page.locator('#global-search').fill('Tasks');
        assert.equal(await page.locator('.global-search-result').count() > 0, true,
          'Ctrl+K search did not return a visible module.');
        await page.keyboard.press('Escape');
        await page.locator('.modal').waitFor({ state: 'detached' });
        const cameraField = page.locator('[data-field-edit]').filter({ hasText: 'Camera Name' });
        if (await cameraField.count()) {
          await cameraField.first().click();
          await page.locator('.field-ribbon').filter({ has: page.locator('[name="ribbon-label"]') }).waitFor({ state: 'visible' });
          const ribbon = page.locator('.field-ribbon').filter({ has: page.locator('[name="ribbon-label"]') });
          assert.equal(await ribbon.locator('[name="ribbon-label"]').count(), 1, 'Field ribbon is missing label editing.');
          assert.equal(await ribbon.locator('[name="ribbon-type"]').isDisabled(), true,
            'A field with saved records did not lock type changes.');
          assert.equal(await ribbon.locator('[name="ribbon-label"][value]').inputValue(), 'Camera Name',
            'Field key was exposed as an editable label or the wrong field opened.');
          await ribbon.locator('[name="ribbon-label"]').fill('Camera Name Edited');
          await ribbon.locator('[data-ribbon-save]').click();
          await page.waitForFunction(() => document.body.innerText.includes('Saved') || document.querySelector('.toast'));
          await page.locator('#field-mode-toggle [data-field-mode="advanced"]').click();
          assert.equal(await page.locator('[data-field-advanced]:visible').count() > 0, true,
            'Advanced field mode did not reveal guidance/type-specific controls.');
        }
      }
      if (href === '#/supply') await switchDepartment('Administration & Support Workforce');
    }
    const mobileAuditRoutes = [
      ['Departments', '#/departments', 'شعبے'],
      ...ownerRoutes.map(([label, href]) => [label, href, ({
        '#/admin': 'شعبے کے ماڈیول',
        '#/attendance': 'حاضری',
        '#/notifications': 'اطلاعات',
        '#/biometric': 'حاضری کے آلات',
      })[href] || null]),
    ];
    const mobileAdminDepartmentId = await page.locator('#deptsel option').filter({ hasText: 'Administration & Support Workforce' }).getAttribute('value');
    const mobileSupplyDepartmentId = await page.locator('#deptsel option').filter({ hasText: 'Supply, Store & Logistics' }).getAttribute('value');
    const selectDepartmentId = async (id) => {
      if (!id || await page.locator('#deptsel').inputValue() === id) return;
      const response = page.waitForResponse((item) =>
        new URL(item.url()).pathname === `/api/departments/${id}/config` && item.status() === 200);
      await page.locator('#deptsel').selectOption(id);
      await response;
      await page.waitForFunction((value) => document.querySelector('#deptsel')?.value === value, id);
    };
    await page.setViewportSize({ width: 380, height: 800 });
    for (const language of ['en', 'ur']) {
      if (language === 'ur') {
        await openMobileMenu(page);
        await page.locator('#side').evaluate((menu) => { menu.scrollTop = menu.scrollHeight; });
        await page.locator('#langbtn').click();
        await page.waitForFunction(() => localStorage.getItem('ecmsLang') === 'ur' && document.body.dir === 'rtl');
        await openMobileMenu(page);
        const rtlDrawerBounds = await page.locator('#side').evaluate((menu) => {
          const bounds = menu.getBoundingClientRect();
          return { left: bounds.left, right: bounds.right };
        });
        assert.ok(rtlDrawerBounds.left >= 0 && rtlDrawerBounds.right <= 380,
          `Urdu drawer is outside the viewport: ${JSON.stringify(rtlDrawerBounds)}`);
        await page.locator('#side a[href="#/tasks"]').click();
        await waitForView('#/tasks');
        await page.waitForFunction(() => {
          const menu = document.querySelector('#side');
          const bounds = menu?.getBoundingClientRect();
          return Boolean(menu && !menu.classList.contains('open') && bounds && bounds.left >= window.innerWidth);
        });
      }
      for (const [label, href, expectedHeading] of mobileAuditRoutes) {
        await selectDepartmentId(href === '#/supply' ? mobileSupplyDepartmentId : mobileAdminDepartmentId);
        await page.evaluate((nextHash) => { window.location.hash = nextHash; }, href);
        await waitForView(href);
        await checkMobileLayout(`${language} owner ${label}`, language === 'ur' ? expectedHeading : null);
      }
    }
    await openMobileMenu(page);
    await page.locator('#side').evaluate((menu) => { menu.scrollTop = menu.scrollHeight; });
    await page.locator('#langbtn').click();
    await page.waitForFunction(() => localStorage.getItem('ecmsLang') === 'en' && document.body.dir === 'ltr');
    assert.equal(await page.locator('#side.open').count(), 0, 'Changing back to English should close the mobile drawer.');
    await page.setViewportSize({ width: 1360, height: 900 });
    await selectDepartmentId(mobileAdminDepartmentId);
    activeScreen = 'owner custom field files';
    const fieldFileIssueStart = issuesFor(activeScreen).length;
    const fileRegister = await page.evaluate(async () => {
      const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` };
      const departmentsResponse = await fetch('/api/departments', { headers: { Authorization: `Bearer ${state.token}` } });
      const departments = await departmentsResponse.json();
      const department = departments[0];
      if (!department) throw new Error('No department available for file fixture.');
      const typeResponse = await fetch('/api/record-types', {
        method: 'POST',
        headers,
        body: JSON.stringify({ department_id: department.id, name: 'UI File Register', code: 'ui_file_register' }),
      });
      const type = await typeResponse.json();
      if (!typeResponse.ok) throw new Error(`Register fixture HTTP ${typeResponse.status}: ${type.error || 'failed'}`);
      const fieldResponse = await fetch('/api/fields', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          department_id: department.id, scope: 'record', record_type_id: type.id,
          key: 'ui_photo', label: 'UI photo', type: 'photo',
        }),
      });
      const field = await fieldResponse.json();
      if (!fieldResponse.ok) throw new Error(`Field fixture HTTP ${fieldResponse.status}: ${field.error || 'failed'}`);
      return { id: type.id };
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#side').waitFor({ state: 'visible' });
    await page.evaluate((id) => { window.location.hash = `#/rec/${id}`; }, fileRegister.id);
    await waitForView(`#/rec/${fileRegister.id}`);
    assert.equal(await page.locator('#add').count(), 1,
      `The file register did not render Add: ${await page.locator('#view').innerText()}`);
    await page.locator('#add').click();
    const filePicker = page.locator('[data-field-file-picker="ui_photo"]');
    await filePicker.waitFor({ state: 'visible' });
    const fieldFileCapability = await page.evaluate(async () => {
      const response = await fetch('/api/field-files/capability', {
        headers: { Authorization: `Bearer ${state.token}` },
      });
      return response.json();
    });
    assert.equal(await filePicker.isDisabled(), !fieldFileCapability.available,
      'Custom field file control did not match the private storage capability.');
    if (!fieldFileCapability.available) {
      await page.getByText('Private file storage is not available on this deployment.').waitFor({ state: 'visible' });
      await page.getByRole('button', { name: 'Close' }).click();
    } else {
      await filePicker.setInputFiles({
        name: 'ui-gate.png',
        mimeType: 'image/png',
        buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l3sAAAAASUVORK5CYII=', 'base64'),
      });
      await page.getByText(/ui-gate\.png/).waitFor({ state: 'visible' });
      await page.locator('#rf button[type="submit"]').click();
      await page.getByRole('button', { name: 'View file' }).waitFor({ state: 'visible' });
      await page.getByRole('button', { name: 'View file' }).click();
      await page.locator('.modal img').waitFor({ state: 'visible' });
      await page.getByRole('button', { name: 'Close' }).click();
    }
    await checkScreen('owner custom field files', fieldFileIssueStart);
    console.log(`PASS owner navigation and clean rendering for ${ownerRoutes.length} main screens`);

    const headPage = await browser.newPage({ viewport: { width: 1360, height: 900 } });
    await headPage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await headPage.locator('#lf').waitFor({ state: 'visible' });
    await headPage.getByLabel('Username').fill(departmentHead.username);
    await headPage.getByLabel('Password').fill(departmentHead.password);
    await headPage.getByRole('button', { name: 'Log in', exact: true }).click();
    await headPage.locator('#side').waitFor({ state: 'visible' });
    for (const [label, href] of [['My Day', '#/my'], ['Tasks', '#/tasks']]) {
      await headPage.locator(`#side a[href="${href}"]`).click();
      await headPage.waitForFunction((expected) => window.location.hash === expected, href);
      await headPage.locator('#view > [data-route-generation] > *').first().waitFor({ state: 'visible' });
      const createTask = headPage.getByRole('button', { name: /New task/i });
      await createTask.waitFor({ state: 'visible' });
      assert.equal(await createTask.isEnabled(), true, `Department head cannot create tasks from ${label}.`);
    }
    await headPage.locator('#logout').click();
    await headPage.locator('#lf').waitFor({ state: 'visible' });
    await headPage.getByLabel('Username').fill(ssrHead.username);
    await headPage.getByLabel('Password').fill(ssrHead.password);
    const ssrLoginResponse = headPage.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/auth/login'
      && response.request().method() === 'POST');
    await headPage.getByRole('button', { name: 'Log in', exact: true }).click();
    assert.equal((await ssrLoginResponse).status(), 200, 'SSR department head login did not complete before the navigation check.');
    await headPage.locator('#side').waitFor({ state: 'visible' });
    await headPage.locator('#side a[href="#/wall"]').waitFor({ state: 'visible' });
    const amiUiErrors = [];
    let expectedAmiUnavailable = false;
    headPage.on('console', (message) => {
      if (message.type() !== 'error') return;
      if (expectedAmiUnavailable && /server responded with a status of 503 \(Service Unavailable\)/i.test(message.text())) return;
      amiUiErrors.push(redact(message.text()));
    });
    headPage.on('pageerror', (error) => amiUiErrors.push(redact(error.message)));
    headPage.on('crash', () => amiUiErrors.push('page crashed'));
    await headPage.locator('#side a[href="#/wall"]').click();
    await headPage.waitForFunction(() => window.location.hash === '#/wall');
    expectedAmiUnavailable = true;
    const amiUnavailableResponse = headPage.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/ssr/exchange/live-status');
    await headPage.getByRole('button', { name: /PBX Live Status/ }).click();
    assert.equal((await amiUnavailableResponse).status(), 503, 'Unconfigured AMI did not return the expected unavailable status.');
    await headPage.getByText('Asterisk AMI is not configured').waitFor({ state: 'visible' });
    expectedAmiUnavailable = false;
    assert.equal(amiUiErrors.length, 0, `PBX Live Status had browser errors: ${amiUiErrors.join('; ')}`);
    await headPage.locator('#logout').click();
    await headPage.locator('#lf').waitFor({ state: 'visible' });
    await headPage.getByLabel('Username').fill(vehicularHead.username);
    await headPage.getByLabel('Password').fill(vehicularHead.password);
    await headPage.getByRole('button', { name: 'Log in', exact: true }).click();
    await headPage.locator('#side a[href="#/fleet"]').waitFor({ state: 'visible' });
    const fleetUiErrors = [];
    headPage.on('console', (message) => { if (message.type() === 'error') fleetUiErrors.push(redact(message.text())); });
    headPage.on('pageerror', (error) => fleetUiErrors.push(redact(error.message)));
    headPage.on('crash', () => fleetUiErrors.push('page crashed'));
    await headPage.locator('#side a[href="#/fleet"]').click();
    await headPage.waitForFunction(() => window.location.hash === '#/fleet');
    await headPage.getByTestId('traccar-sync-status').getByText(/not configured/).waitFor({ state: 'visible' });
    assert.equal(await headPage.locator('#sync-traccar').count(), 0, 'Traccar sync button is visible without server configuration.');
    assert.equal(fleetUiErrors.length, 0, `Fleet Traccar status had browser errors: ${fleetUiErrors.join('; ')}`);
    await headPage.close();
    console.log('PASS department-head task creation, unavailable PBX state, and unconfigured Fleet sync status');

    activeScreen = 'owner logout';
    const logoutStart = issuesFor(activeScreen).length;
    const ownerLogoutResponse = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/auth/logout'
      && response.request().method() === 'POST');
    const [, ownerLogout] = await Promise.all([page.locator('#logout').click(), ownerLogoutResponse]);
    assert.equal(ownerLogout.status(), 200, `Owner logout returned HTTP ${ownerLogout.status()}.`);
    await page.locator('#lf').waitFor({ state: 'visible' });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#lf').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#side').count(), 0, 'Reload restored a session after logout.');
    const logout401s = unauthorizedResponses.filter((response) => response.screen === 'owner logout');
    assert.equal(logout401s.length, 1, 'Logout reload did not produce only the expected unauthenticated refresh.');
    assert.equal(logout401s[0].method, 'POST');
    assert.equal(logout401s[0].path, '/api/auth/refresh');
    await checkScreen('owner logout', logoutStart);
    console.log('PASS logout followed by reload returns to unauthenticated login');

    activeScreen = 'auditor login';
    issueStart = issuesFor(activeScreen).length;
    await page.getByLabel('Username').fill(auditor.username);
    await page.getByLabel('Password').fill(auditor.password);
    await page.getByRole('button', { name: 'Log in', exact: true }).click();
    await page.locator('#side').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#side a[href="#/admin"]').count(), 1, 'Auditor should be able to view read-only Setup.');
    assert.equal(await page.locator('#side a[href="#/notifications"]').count(), 1,
      'Auditor cannot access the notification metadata view.');
    await page.locator('#side a[href="#/admin"]').click();
    await page.waitForFunction(() => window.location.hash === '#/admin');
    await page.locator('#department-module-settings').waitFor({ state: 'visible' });
    await page.getByText('Module settings are read-only.').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#department-module-settings [data-module-toggle]').count(), 0,
      'Auditor sees module mutation controls in Setup.');
    await page.locator('#offline-pin-devices-panel').waitFor({ state: 'visible' });
    await page.getByText('Auditor view is redacted and read-only.').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#offline-pin-devices-panel [data-offline-device-revoke]').count(), 0,
      'Auditor sees offline device mutation controls.');
    await page.locator('#field-file-orphan-report').waitFor({ state: 'visible' });
    await page.getByText('Auditor report is redacted and read-only.').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#field-file-orphan-report [data-delete-orphan]').count(), 0,
      'Auditor sees a field-file delete control.');
    await checkScreen('auditor login', issueStart);

    await openRoute('auditor Attendance', '#/attendance');
    assert.equal(await page.locator('[data-attend], [data-attend-qr], [data-attend-gps], #copy-attend-qr').count(), 0,
      'Auditor sees attendance mutation controls.');
    await openRoute('auditor Leave requests', '#/leave');
    assert.equal(await page.locator('#leave-form, [data-leave-decision], [data-leave-cancel]').count(), 0,
      'Auditor sees leave mutation controls.');
    await openRoute('auditor Chat Boards', '#/chat');
    const composer = page.locator('.composer');
    await composer.waitFor({ state: 'visible' });
    assert.match(await composer.innerText(), /Read-only \(auditor\)/, 'Auditor chat is not marked read-only.');
    assert.equal(await page.locator('#cf, [data-ack]').count(), 0, 'Auditor sees chat mutation controls.');
    await openRoute('auditor Notifications', '#/notifications');
    assert.equal(await page.locator('#notification-enabled, .notification-template, #notification-consent-form, #notification-test-form').count(), 0,
      'Auditor sees notification management controls.');
    assert.equal(await page.locator('table tr th').allTextContents().then((headers) => headers.join(' ')).then((text) => /Employee|contact/i.test(text)), false,
      'Auditor sees recipient names or contact data in notification metadata.');

    for (const href of ['#/tasks', '#/my']) {
      await openRoute(`auditor ${href}`, href);
      const createTask = page.getByRole('button', { name: /New task/ });
      assert.equal(await createTask.count(), 0, `Auditor sees a task creation control on ${href}.`);
    }
    console.log('PASS auditor sees no task creation controls; Attendance, Leave, Chat, and Notifications remain read-only');

    activeScreen = 'pending logout retry';
    await context.setOffline(true);
    await page.locator('#logout').click();
    await page.locator('#pending-logout-status').waitFor({ state: 'visible' });
    const pendingUsername = `ui-${crypto.randomBytes(8).toString('hex')}`;
    const pendingPassword = crypto.randomBytes(16).toString('hex');
    redactions.push(pendingPassword);
    await page.getByLabel('Username').fill(pendingUsername);
    await page.getByLabel('Password').fill(pendingPassword);
    await page.getByLabel('Password').evaluate((input) => {
      input.focus();
      input.setSelectionRange(3, 9);
    });
    await page.evaluate(() => { window.__uiLoginFormBeforeOnlineRetry = document.querySelector('#lf'); });
    const logoutResponse = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/auth/logout'
      && response.request().method() === 'POST');
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    const pendingLogout = await logoutResponse;
    assert.equal(pendingLogout.status(), 200, `Pending logout retry returned HTTP ${pendingLogout.status()}.`);
    await page.locator('#pending-logout-status').waitFor({ state: 'detached' });
    const retryState = await page.evaluate(({ expectedUsername, expectedPassword }) => {
      const username = document.querySelector('#login-username');
      const password = document.querySelector('#login-password');
      return {
        usernamePreserved: username?.value === expectedUsername,
        passwordPreserved: password?.value === expectedPassword,
        focusPreserved: document.activeElement?.id === 'login-password',
        selectionPreserved: password?.selectionStart === 3 && password?.selectionEnd === 9,
        formPreserved: window.__uiLoginFormBeforeOnlineRetry === document.querySelector('#lf'),
      };
    }, { expectedUsername: pendingUsername, expectedPassword: pendingPassword });
    assert.ok(retryState.usernamePreserved && retryState.passwordPreserved && retryState.focusPreserved
      && retryState.selectionPreserved && retryState.formPreserved,
    'Online logout retry changed the login fields, focus, selection, or form node.');
    assert.equal(await page.locator('#side').count(), 0, 'Pending logout retry restored an authenticated session.');
    console.log('PASS online retry preserves login input values, focus, selection, and form node');

    const offlineReloadContext = await browser.newContext({
      viewport: { width: 380, height: 844 },
      serviceWorkers: 'allow',
    });
    try {
      const offlinePage = await offlineReloadContext.newPage();
      const offlineIssues = [];
      let offlinePhase = 'login';
      offlinePage.on('console', (message) => {
        if (message.type() !== 'error') return;
        const text = message.text();
        if ((offlinePhase === 'login' && /Failed to load resource:.*401 \(Unauthorized\)/i.test(text))
          || (offlinePhase === 'offline' && /net::ERR_INTERNET_DISCONNECTED/i.test(text))) return;
        offlineIssues.push(redact(text));
      });
      offlinePage.on('pageerror', (error) => offlineIssues.push(redact(error.message)));
      offlinePage.on('crash', () => offlineIssues.push('page crashed'));

      await offlinePage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await offlinePage.locator('#lf').waitFor({ state: 'visible' });
      await offlinePage.getByLabel('Username').fill(owner.username);
      await offlinePage.getByLabel('Password').fill(owner.password);
      await offlinePage.getByRole('button', { name: 'Log in', exact: true }).click();
      await offlinePage.locator('#side').waitFor({ state: 'visible' });
      offlinePhase = 'online';
      await offlinePage.locator('#menu').click();
      await offlinePage.locator('#side.open').waitFor({ state: 'visible' });
      await offlinePage.getByRole('link', { name: 'Chat Boards' }).click();
      await offlinePage.waitForFunction(() => window.location.hash === '#/chat');
      await offlinePage.locator('#view > [data-route-generation] > *').first().waitFor({ state: 'visible' });
      const technicalBoard = offlinePage.locator('.chlist a[data-c]').filter({ hasText: 'tech-board' });
      await technicalBoard.waitFor({ state: 'visible' });
      await technicalBoard.click();
      await offlinePage.getByText('Please update your task status before leaving the site.', { exact: false }).waitFor({ state: 'visible' });
      const cacheTarget = await offlinePage.evaluate(async () => {
        const user = await fetch('/api/me', {
          headers: { Authorization: `Bearer ${sessionStorage.getItem('ecmsToken')}` },
        }).then((response) => response.json());
        const channels = await window.ecmsOffline.getChatChannels(user.id);
        const channel = channels.find((item) => item.name === 'tech-board');
        return { userId: user.id, channelId: channel && channel.id };
      });
      assert(cacheTarget.channelId, 'The Technical chat channel was not available before offline reload.');
      await offlinePage.waitForFunction(async ({ userId, channelId }) => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open('ecms-offline', 2);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const entry = await new Promise((resolve, reject) => {
          const transaction = db.transaction('chat_cache', 'readonly');
          const request = transaction.objectStore('chat_cache').get(`${userId}:messages:${channelId}`);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        db.close();
        return Array.isArray(entry && entry.value) && entry.value.length >= 1;
      }, cacheTarget);
      await offlinePage.evaluate(async () => { await navigator.serviceWorker.ready; });
      await offlinePage.waitForFunction(async () => {
        const cache = await caches.open('ecms-shell-v42');
        const paths = (await cache.keys()).map((request) => new URL(request.url).pathname);
        return ['/index.html', '/app.js', '/offline-store.js', '/vault-crypto.js', '/vault-store.js', '/session-snapshot.js']
          .every((path) => paths.includes(path));
      });
      const cachedChat = await offlinePage.evaluate(async ({ userId, channelId }) => {
        const messages = await window.ecmsOffline.getChatMessages(userId, channelId);
        return {
          userId,
          channelId,
          messages: messages.map((message) => message.body),
        };
      }, cacheTarget);
      assert(cachedChat.channelId, 'The Technical chat channel was not cached before offline reload.');
      assert(cachedChat.messages.some((body) => /Please update your task status before leaving the site/i.test(body)),
        'The seeded chat history was not cached before offline reload.');

      offlinePhase = 'offline';
      await offlineReloadContext.setOffline(true);
      await offlinePage.reload({ waitUntil: 'domcontentloaded' });
      await offlinePage.locator('#view').getByText('Cached history is read-only.', { exact: false }).waitFor({ state: 'visible' });
      await offlinePage.getByText('Please update your task status before leaving the site.', { exact: false }).waitFor({ state: 'visible' });
      assert.equal(await offlinePage.locator('#lf').count(), 0, 'Same-tab offline reload returned to login.');
      assert.equal(await offlinePage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false,
        'Same-tab offline chat overflows at 380px.');
      assert.equal(offlineIssues.length, 0, `Same-tab offline reload had browser errors: ${offlineIssues.join('; ')}`);
      console.log('PASS same-tab offline reload opens cached read-only chat');

      const freshOfflinePage = await offlineReloadContext.newPage();
      const freshOfflineIssues = [];
      freshOfflinePage.on('console', (message) => {
        if (message.type() === 'error' && !/net::ERR_INTERNET_DISCONNECTED/i.test(message.text())) {
          freshOfflineIssues.push(redact(message.text()));
        }
      });
      freshOfflinePage.on('pageerror', (error) => freshOfflineIssues.push(redact(error.message)));
      freshOfflinePage.on('crash', () => freshOfflineIssues.push('page crashed'));
      await freshOfflinePage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await freshOfflinePage.locator('#lf').waitFor({ state: 'visible' });
      assert.equal(await freshOfflinePage.locator('#view').count(), 0, 'Fresh offline start restored a session without a tab token.');
      assert.equal(await freshOfflinePage.getByText('Please update your task status before leaving the site.', { exact: false }).count(), 0,
        'Fresh offline start exposed cached chat without an authenticated tab session.');
      await freshOfflinePage.locator('#login-username').fill(owner.username);
      await freshOfflinePage.locator('#login-password').fill(owner.password);
      await freshOfflinePage.locator('#lf button[type="submit"]').click();
      await freshOfflinePage.getByText('You appear to be offline. Signing in needs an internet connection.', { exact: true }).waitFor({ state: 'visible' });
      await freshOfflinePage.locator('#lang').click();
      await freshOfflinePage.locator('#lf').waitFor({ state: 'visible' });
      assert.equal(await freshOfflinePage.evaluate(() => document.body.dir), 'rtl',
        'Urdu login did not enable RTL at 380px.');
      await freshOfflinePage.locator('#login-username').fill(owner.username);
      await freshOfflinePage.locator('#login-password').fill(owner.password);
      await freshOfflinePage.locator('#lf button[type="submit"]').click();
      await freshOfflinePage.getByText('آپ آف لائن لگ رہے ہیں۔ سائن اِن کے لیے انٹرنیٹ کنکشن چاہیے۔', { exact: true }).waitFor({ state: 'visible' });
      assert.equal(await freshOfflinePage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false,
        'Fresh offline login overflows at 380px.');
      assert.equal(freshOfflineIssues.length, 0, `Fresh offline start had browser errors: ${freshOfflineIssues.join('; ')}`);
      await freshOfflinePage.close();
      console.log('PASS fresh offline start requires online sign-in');

      const desktopOfflineContext = await browser.newContext({
        viewport: { width: 1360, height: 900 },
        serviceWorkers: 'allow',
      });
      try {
        const desktopOfflinePage = await desktopOfflineContext.newPage();
        await desktopOfflinePage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
        await desktopOfflinePage.locator('#lf').waitFor({ state: 'visible' });
        await desktopOfflinePage.locator('#login-username').fill(owner.username);
        await desktopOfflinePage.locator('#login-password').fill(owner.password);
        await desktopOfflineContext.setOffline(true);
        await desktopOfflinePage.locator('#lf button[type="submit"]').click();
        await desktopOfflinePage.getByText('You appear to be offline. Signing in needs an internet connection.', { exact: true }).waitFor({ state: 'visible' });
        assert.equal(await desktopOfflinePage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false,
          'Desktop offline login overflows horizontally.');
        console.log('PASS desktop password login shows offline-network message');
      } finally {
        await desktopOfflineContext.close();
      }

      offlinePhase = 'online';
      await offlineReloadContext.setOffline(false);
      await offlinePage.waitForFunction(() => document.querySelector('#sync-status')?.textContent?.includes('Online'));
      await offlinePage.locator('#menu').click();
      await offlinePage.locator('#side.open').waitFor({ state: 'visible' });
      const logoutResponse = offlinePage.waitForResponse((response) =>
        new URL(response.url()).pathname === '/api/auth/logout'
        && response.request().method() === 'POST');
      await offlinePage.locator('#logout').click();
      assert.equal((await logoutResponse).status(), 200, 'Offline reload fixture logout failed.');
      await offlinePage.locator('#lf').waitFor({ state: 'visible' });
      offlinePhase = 'offline';
      await offlineReloadContext.setOffline(true);
      await offlinePage.reload({ waitUntil: 'domcontentloaded' });
      await offlinePage.locator('#lf').waitFor({ state: 'visible' });
      assert.equal(await offlinePage.getByText('Please update your task status before leaving the site.', { exact: false }).count(), 0,
        'Offline reload exposed cached chat after logout.');
      assert.equal(await offlinePage.locator('#side').count(), 0, 'Offline reload restored a session after logout.');
      assert.equal(await offlinePage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false,
        'Post-logout offline login overflows at 380px.');
      assert.equal(offlineIssues.length, 0, `Post-logout offline reload had browser errors: ${offlineIssues.join('; ')}`);
      console.log('PASS offline reload after logout shows no prior session or chat');
    } finally {
      try {
        await offlineReloadContext.setOffline(false);
      } finally {
        await offlineReloadContext.close();
      }
    }

    await page.close();
    await stopServer(child);
    child = null;
    await cleanTestFiles();
    initializeAdminOnlyDatabase();
    const adminOnlyServer = startServer();
    child = adminOnlyServer.child;
    const adminOnlyPort = await adminOnlyServer.readyPromise;
    assert.equal(adminOnlyPort, parsedPort, 'Admin-only UI server did not use PORT.');

    const adminPage = await context.newPage();
    const moduleIssues = [];
    let activeModuleRoute = 'owner department setup';
    await adminPage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await adminPage.setViewportSize({ width: 1360, height: 900 });
    await adminPage.locator('#lf').waitFor({ state: 'visible' });
    await adminPage.getByLabel('Username').fill(owner.username);
    await adminPage.getByLabel('Password').fill(owner.password);
    await adminPage.getByRole('button', { name: 'Log in', exact: true }).click();
    await adminPage.locator('#side').waitFor({ state: 'visible' });
    assert((await context.cookies()).some((cookie) => cookie.name === 'ecms_refresh'),
      'Owner login did not establish the refresh cookie needed for the session-isolation check.');
    await adminPage.locator('#side a[href="#/departments"]').click();
    await adminPage.waitForFunction(() => window.location.hash === '#/departments');
    await adminPage.locator('#department-page-form').waitFor({ state: 'visible' });
    adminPage.on('dialog', async (dialog) => {
      if (dialog.type() === 'prompt') {
        if (/current password/i.test(dialog.message())) await dialog.accept(owner.password);
        else {
          const code = dialog.message().match(/Type (\S+) or/);
          await dialog.accept(code ? code[1] : 'QC');
        }
      } else {
        await dialog.accept();
      }
    });
    assert.deepEqual(await adminPage.locator('#deptsel option').allTextContents(), ['Admin'],
      'Admin-only fixture must start with exactly one active department.');
    const departmentSelect = adminPage.locator('#department-choice');
    const availableCodes = await departmentSelect.locator('option').evaluateAll((options) => options.map((option) => option.value).filter(Boolean));
    assert.deepEqual(availableCodes, ['CLER', 'ACC', 'VEH', 'SUP', 'SEC', 'TECH', 'SSR', 'CUSTOM'],
      'Department choices do not match the standard catalog or the existing Admin alias was not excluded.');
    console.log('PASS Admin-only owner setup displays only non-duplicate standard department choices');

    const headPassword = crypto.randomBytes(16).toString('hex');
    redactions.push(headPassword);
    const adminFixtureDb = new Database(dbFile);
    let adminDepartmentId;
    let inactiveSupplyId;
    let setupHeadId;
    try {
      adminDepartmentId = adminFixtureDb.prepare("SELECT id FROM departments WHERE name='Admin'").get().id;
      inactiveSupplyId = adminFixtureDb.prepare("INSERT INTO departments (code,name,active) VALUES ('OLD_SUP','Supply, Store & Logistics',0)").run().lastInsertRowid;
      setupHeadId = Number(adminFixtureDb.prepare(`INSERT INTO users (username,password_hash,full_name,role,department_id,created_at)
        VALUES (?,?,?,?,?,?)`).run('setup.head', bcrypt.hashSync(headPassword, 10), 'Setup Head', 'head', adminDepartmentId, new Date().toISOString()).lastInsertRowid);
      assert.equal(adminFixtureDb.prepare('SELECT role FROM users WHERE username=?').get('setup.head')?.role,
        'head', 'The non-owner UI fixture was not created in the disposable database.');
    } finally { adminFixtureDb.close(); }

    await adminPage.reload({ waitUntil: 'domcontentloaded' });
    await adminPage.locator('#side').waitFor({ state: 'visible' });
    const enrolledDevice = await adminPage.evaluate(async ({ userId, password }) => {
      const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` };
      const policy = await fetch('/api/auth/offline-policy', {
        method: 'PUT', headers, body: JSON.stringify({ enabled: true, max_age_days: 7 }),
      });
      const result = await fetch('/api/auth/offline-devices', {
        method: 'POST', headers,
        body: JSON.stringify({ user_id: userId, name: 'Owner managed phone', current_password: password }),
      });
      return { policyStatus: policy.status, status: result.status, body: await result.json() };
    }, { userId: setupHeadId, password: owner.password });
    assert.equal(enrolledDevice.policyStatus, 200);
    assert.equal(enrolledDevice.status, 201, 'Owner could not enroll an offline device through the management API.');
    await adminPage.locator('#side a[href="#/admin"]').click();
    await adminPage.waitForFunction(() => window.location.hash === '#/admin');
    await adminPage.locator('#offline-pin-devices-panel').waitFor({ state: 'visible' });
    await adminPage.locator('#field-file-orphan-report').waitFor({ state: 'visible' });
    assert.equal(await adminPage.locator('#field-file-orphan-report [data-delete-orphan], #field-file-orphan-report button').count(), 0,
      'Orphan report includes a delete action.');
    const managedDevice = adminPage.locator(`#offline-pin-devices-panel [data-offline-device-revoke="${enrolledDevice.body.device.id}"]`);
    await managedDevice.waitFor({ state: 'visible' });
    assert.equal(await adminPage.locator('#offline-pin-devices-panel').innerText().then((text) => text.includes('setup.head')), true,
      'Owner device list did not show the enrolled user.');
    await adminPage.setViewportSize({ width: 380, height: 844 });
    assert.equal(await adminPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false,
      'Offline device management overflows horizontally at 380px.');
    const revokeResponse = adminPage.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/auth/offline-devices/${enrolledDevice.body.device.id}/revoke`
      && response.request().method() === 'POST');
    await managedDevice.click();
    assert.equal((await revokeResponse).status(), 200, 'Owner could not revoke an offline device from Setup.');
    await adminPage.locator('#offline-pin-devices-panel').getByText('Revoked', { exact: true }).waitFor({ state: 'visible' });
    assert.equal(await adminPage.locator('#offline-pin-devices-panel [data-offline-device-revoke]').count(), 0,
      'Revoked device still exposes a revoke control.');
    await adminPage.setViewportSize({ width: 1360, height: 900 });
    await adminPage.locator('#side a[href="#/departments"]').click();
    await adminPage.locator('#department-page-form').waitFor({ state: 'visible' });
    assert.equal(await adminPage.locator(`[data-department-revive="${inactiveSupplyId}"]`).count(), 1,
      'Inactive departments are not shown separately on the Departments page.');
    await departmentSelect.selectOption('SUP');
    const inactiveDepartmentReviveResponse = adminPage.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/departments/${inactiveSupplyId}/active`
      && response.request().method() === 'PUT');
    await adminPage.locator('#department-page-form button[type="submit"]').click();
    assert.equal((await inactiveDepartmentReviveResponse).status(), 200,
      'Adding a standard department did not offer to revive the matching inactive one.');
    await adminPage.locator('#deptsel option').filter({ hasText: 'Supply, Store & Logistics' }).waitFor({ state: 'attached' });
    assert.equal(await adminPage.locator(`[data-department-revive="${inactiveSupplyId}"]`).count(), 0,
      'A revived department still appears in the inactive list.');

    await departmentSelect.selectOption('CUSTOM');
    await adminPage.locator('#custom-department-name').fill('Quality Control');
    await adminPage.locator('#custom-department-code').fill('QC');
    await adminPage.locator('#department-page-form button[type="submit"]').click();
    await adminPage.locator('#deptsel option').filter({ hasText: 'Quality Control' }).waitFor({ state: 'attached' });
    assert.equal(await adminPage.locator('#deptsel').inputValue(),
      await adminPage.locator('#deptsel option').filter({ hasText: 'Quality Control' }).getAttribute('value'),
      'Custom Quality Control department was not selected in the top dropdown.');

    await departmentSelect.selectOption('CUSTOM');
    await adminPage.locator('#custom-department-name').fill('Quality Control');
    await adminPage.locator('#custom-department-code').fill('QC');
    await adminPage.locator('#department-page-form button[type="submit"]').click();
    await adminPage.locator('.toast.err').last().waitFor({ state: 'visible' });
    assert.match(await adminPage.locator('.toast.err').last().innerText(), /already exists/i,
      'A duplicate custom department was not rejected.');

    const adminAliasStatus = await adminPage.evaluate(async () => {
      const token = sessionStorage.getItem('ecmsToken');
      const response = await fetch('/api/departments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ code: 'ADM', name: 'Administration & Support Workforce' }),
      });
      return response.status;
    });
    assert.equal(adminAliasStatus, 409, 'The Admin department alias was not protected from duplicate creation.');

    const qualityDepartmentId = await adminPage.locator('#deptsel').inputValue();
    assert.equal(await adminPage.locator('#side a[href="#/wall"]').count(), 0,
      'Camera Wall navigation is visible while the custom department flag is off.');
    await adminPage.locator('#side a[href="#/admin"]').click();
    await adminPage.waitForFunction(() => window.location.hash === '#/admin');
    const setupFleetToggle = adminPage.locator(`#department-module-settings [data-module-toggle="fleet_gps"][data-dept-id="${qualityDepartmentId}"]`);
    await setupFleetToggle.waitFor({ state: 'visible' });
    assert.equal(await setupFleetToggle.isVisible(), true, 'Setup does not offer Fleet assignment for a custom department.');
    for (const module of ['camera_wall', 'fleet_gps', 'security', 'supply', 'technical', 'clerical', 'accounts']) {
      assert.equal(await adminPage.locator(`#department-module-settings [data-module-toggle="${module}"][data-dept-id="${qualityDepartmentId}"]`).count(), 1,
        `Setup does not offer the ${module} module to a custom department.`);
    }
    assert.equal(await adminPage.locator('#department-module-settings [data-module-toggle="telephone_exchange"]').count(), 0,
      'Telephone exchange should remain unavailable to custom departments.');
    await adminPage.setViewportSize({ width: 380, height: 844 });
    assert.equal(await adminPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false,
      'Department module Setup overflows horizontally at 380px.');
    await openMobileMenu(adminPage);
    await adminPage.locator('#side').evaluate((menu) => { menu.scrollTop = menu.scrollHeight; });
    await adminPage.locator('#langbtn').click();
    await adminPage.waitForFunction(() => localStorage.getItem('ecmsLang') === 'ur' && document.body.dir === 'rtl');
    await adminPage.locator('#department-module-settings').getByText('شعبے کے ماڈیول').waitFor({ state: 'visible' });
    assert.equal(await adminPage.locator(`#department-module-settings [data-module-toggle="fleet_gps"][data-dept-id="${qualityDepartmentId}"]`).isVisible(),
      true, 'Custom module toggles are not visible in Urdu Setup.');
    assert.equal(await adminPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false,
      'Urdu department module Setup overflows horizontally at 380px.');
    await openMobileMenu(adminPage);
    await adminPage.locator('#side').evaluate((menu) => { menu.scrollTop = menu.scrollHeight; });
    await adminPage.locator('#langbtn').click();
    await adminPage.waitForFunction(() => localStorage.getItem('ecmsLang') === 'en' && document.body.dir === 'ltr');
    await adminPage.setViewportSize({ width: 1360, height: 900 });
    const enableCustomFleet = adminPage.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/departments/${qualityDepartmentId}/modules`
      && response.request().method() === 'PUT');
    await setupFleetToggle.check();
    assert.equal((await enableCustomFleet).status(), 200, 'Owner could not enable Fleet from Setup for a custom department.');
    await adminPage.locator('#side a[href="#/fleet"]').waitFor({ state: 'visible' });
    await adminPage.locator('#department-module-settings').getByText(/live positions need Traccar configuration and a running sync worker/i).waitFor({ state: 'visible' });
    await adminPage.locator('#langbtn').click();
    await adminPage.locator('#department-module-settings').getByText(/فلیٹ دستیاب ہے، مگر لائیو پوزیشن/).waitFor({ state: 'visible' });
    await adminPage.locator('#langbtn').click();
    const disableCustomFleet = adminPage.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/departments/${qualityDepartmentId}/modules`
      && response.request().method() === 'PUT');
    await adminPage.locator(`#department-module-settings [data-module-toggle="fleet_gps"][data-dept-id="${qualityDepartmentId}"]`).uncheck();
    assert.equal((await disableCustomFleet).status(), 200, 'Owner could not disable Fleet from Setup for a custom department.');
    await adminPage.locator('#side a[href="#/fleet"]').waitFor({ state: 'detached' });
    await adminPage.locator('#side a[href="#/departments"]').click();
    await adminPage.waitForFunction(() => window.location.hash === '#/departments');
    await adminPage.locator('#department-page-form').waitFor({ state: 'visible' });
    await adminPage.locator('#side a[href="#/admin"]').click();
    await adminPage.waitForFunction(() => window.location.hash === '#/admin');
    await adminPage.locator('#department-module-settings').waitFor({ state: 'visible' });
    const cameraModuleToggle = adminPage.locator(`[data-module-toggle="camera_wall"][data-dept-id="${qualityDepartmentId}"]`);
    await cameraModuleToggle.waitFor({ state: 'visible' });
    assert.equal(await cameraModuleToggle.isVisible(), true, 'Owner cannot see the custom department Camera Wall toggle.');
    const cameraModuleResponse = adminPage.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/departments/${qualityDepartmentId}/modules`
      && response.request().method() === 'PUT');
    await cameraModuleToggle.check();
    assert.equal((await cameraModuleResponse).status(), 200, 'Owner could not enable Camera Wall for Quality Control.');
    await adminPage.locator('#side a[href="#/admin"]').click();
    await adminPage.waitForFunction(() => window.location.hash === '#/admin');
    await adminPage.locator('#camera-setup-panel').waitFor({ state: 'visible' });
    assert.equal(await adminPage.locator('[data-setup-section="trades"]').isVisible(), false,
      'Trades are shown by default for a Camera Wall-only custom department.');
    assert.equal(await adminPage.locator('[data-setup-section="task-fields"]').isVisible(), false,
      'Task workforce fields are shown by default for a Camera Wall-only custom department.');
    assert.equal(await adminPage.locator('[data-setup-section="essential"]').filter({ hasText: 'Registers' }).isVisible(), true,
      'Registers are hidden by default for the Camera Wall-only custom department.');
    assert.equal(await adminPage.locator('[data-setup-section="essential"]').filter({ hasText: 'Employees' }).isVisible(), true,
      'Employees are hidden by default for the Camera Wall-only custom department.');
    await adminPage.locator('#camera-setup-panel a[href="#/wall"]').click();
    await adminPage.waitForFunction(() => window.location.hash === '#/wall');
    await adminPage.locator('#side a[href="#/wall"]').waitFor({ state: 'visible' });
    await adminPage.locator('#setup-camera-wall').waitFor({ state: 'visible' });
    await adminPage.locator('#setup-camera-wall').click();
    await adminPage.locator('#add-camera').waitFor({ state: 'visible' });
    await adminPage.locator('#add-camera').click();
    await adminPage.locator('#add').waitFor({ state: 'visible' });
    await adminPage.locator('#add').click();
    await adminPage.locator('#rf').waitFor({ state: 'visible' });
    await adminPage.locator('#rf [name="cf_camera_name"]').fill('Quality Control Gate');
    await adminPage.locator('#rf [name="cf_stream_type"]').selectOption('snapshot');
    await adminPage.locator('#rf [name="cf_stream_url"]').fill('http://127.0.0.1:3280/camera-snapshot.jpg');
    await adminPage.locator('#rf button[type="submit"]').click();
    await adminPage.locator('.toast').last().waitFor({ state: 'visible' });
    await adminPage.locator('[data-t="wall"]').click();
    await adminPage.getByText('Quality Control Gate', { exact: true }).waitFor({ state: 'visible' });
    await adminPage.locator('#side a[href="#/departments"]').click();
    const disableCameraModule = adminPage.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/departments/${qualityDepartmentId}/modules`
      && response.request().method() === 'PUT');
    await adminPage.locator(`[data-module-toggle="camera_wall"][data-dept-id="${qualityDepartmentId}"]`).uncheck();
    assert.equal((await disableCameraModule).status(), 200, 'Owner could not disable Camera Wall for Quality Control.');
    await adminPage.locator('#side a[href="#/wall"]').waitFor({ state: 'detached' });
    await adminPage.evaluate(() => { window.location.hash = '#/wall'; });
    await adminPage.getByText('This module is turned off for the selected department.').waitFor({ state: 'visible' });
    await adminPage.locator('#side a[href="#/departments"]').click();
    const deactivateQualityResponse = adminPage.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/departments/${qualityDepartmentId}/active`
      && response.request().method() === 'PUT');
    await adminPage.locator(`[data-department-deactivate="${qualityDepartmentId}"]`).click();
    assert.equal((await deactivateQualityResponse).status(), 200,
      'Owner could not deactivate an empty custom department after typed confirmation.');
    await adminPage.locator('#deptsel option').filter({ hasText: 'Quality Control' }).waitFor({ state: 'detached' });
    await adminPage.locator(`[data-department-revive="${qualityDepartmentId}"]`).waitFor({ state: 'attached' });
    const reviveQualityResponse = adminPage.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/departments/${qualityDepartmentId}/active`
      && response.request().method() === 'PUT');
    await adminPage.locator(`[data-department-revive="${qualityDepartmentId}"]`).click();
    assert.equal((await reviveQualityResponse).status(), 200, 'Owner could not revive the custom department.');
    await adminPage.locator('#deptsel option').filter({ hasText: 'Quality Control' }).waitFor({ state: 'attached' });
    assert.equal(await adminPage.locator(`[data-module-toggle="camera_wall"][data-dept-id="${qualityDepartmentId}"]`).isChecked(),
      false, 'Reviving the department changed its disabled Camera Wall module flag.');
    const qualityPreserved = new Database(dbFile);
    try {
      const cameraRegister = qualityPreserved.prepare("SELECT id FROM record_types WHERE department_id=? AND code='camera'").get(Number(qualityDepartmentId));
      assert(cameraRegister, 'Reviving the department lost its Camera Wall register.');
      assert.equal(qualityPreserved.prepare('SELECT COUNT(*) AS count FROM records WHERE record_type_id=?').get(cameraRegister.id).count,
        1, 'Reviving the department lost its camera record.');
    } finally { qualityPreserved.close(); }
    console.log('PASS owner enables Camera Wall, sets it up, preserves its data/module flag across deactivate and revive');

    const sharedContextPage = await context.newPage();
    const restoredOwnerRefresh = sharedContextPage.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/auth/refresh');
    const restoredOwnerProfile = sharedContextPage.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/me');
    await sharedContextPage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await sharedContextPage.locator('#side').waitFor({ state: 'visible' });
    const [refreshResponse, profileResponse] = await Promise.all([restoredOwnerRefresh, restoredOwnerProfile]);
    const restoredOwner = await profileResponse.json();
    assert.equal(refreshResponse.status(), 200, 'A new tab did not reproduce shared-context refresh-cookie restoration.');
    assert.equal(profileResponse.status(), 200, 'The restored owner session did not reach /api/me successfully.');
    assert.equal(restoredOwner.username, owner.username, 'The shared browser context restored a different user.');
    await sharedContextPage.close();
    console.log('DIAG shared browser context restored the owner: /api/auth/refresh=200, /api/me=200, role=owner.');

    await context.clearCookies();
    assert.equal((await context.cookies()).some((cookie) => cookie.name === 'ecms_refresh'), false,
      'The refresh cookie remained after isolating the non-owner login context.');
    const nonOwnerPage = await context.newPage();
    await nonOwnerPage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await nonOwnerPage.setViewportSize({ width: 1360, height: 900 });
    await nonOwnerPage.locator('#lf').waitFor({ state: 'visible' });
    assert.equal(context.serviceWorkers().length, 0, 'A service worker unexpectedly controlled the isolated UI test context.');
    await nonOwnerPage.getByLabel('Username').fill('setup.head');
    await nonOwnerPage.getByLabel('Password').fill(headPassword);
    const nonOwnerLoginResponse = nonOwnerPage.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/auth/login');
    await nonOwnerPage.getByRole('button', { name: 'Log in', exact: true }).click();
    assert.equal((await nonOwnerLoginResponse).status(), 200,
      'The disposable non-owner login was rejected or rate-limited.');
    assert.equal(await nonOwnerPage.locator('#side a[href="#/departments"]').count(), 0,
      'A non-owner sees the Departments page in the sidebar.');
    assert.equal(await nonOwnerPage.locator('#side a[href="#/biometric"]').count(), 0,
      'A department head sees biometric device administration in the sidebar.');
    const nonOwnerBiometricStatus = await nonOwnerPage.evaluate(async () => {
      const token = sessionStorage.getItem('ecmsToken');
      const response = await fetch('/api/biometric/devices', {
        headers: { Authorization: `Bearer ${token}` },
      });
      return response.status;
    });
    assert.equal(nonOwnerBiometricStatus, 403, 'A department head can manage biometric devices.');
    assert.equal(await nonOwnerPage.locator('#department-page-form').count(), 0, 'A non-owner sees Add department.');
    await nonOwnerPage.evaluate(() => { window.location.hash = '#/departments'; });
    await nonOwnerPage.getByText('Departments are managed by the owner.').waitFor({ state: 'visible' });
    assert.equal(await nonOwnerPage.locator('[data-module-toggle]').count(), 0, 'A non-owner sees department module toggles.');
    assert.equal(await nonOwnerPage.locator('[data-department-deactivate], [data-department-revive]').count(), 0,
      'A non-owner sees department lifecycle controls.');
    const nonOwnerModuleStatus = await nonOwnerPage.evaluate(async (id) => {
      const token = sessionStorage.getItem('ecmsToken');
      const response = await fetch(`/api/departments/${id}/modules`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ modules: { camera_wall: true } }),
      });
      return response.status;
    }, qualityDepartmentId);
    assert.equal(nonOwnerModuleStatus, 403, 'A non-owner module update request was not denied.');
    const nonOwnerDepartmentStatus = await nonOwnerPage.evaluate(async (id) => {
      const token = sessionStorage.getItem('ecmsToken');
      const response = await fetch(`/api/departments/${id}/active`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ active: false, confirmation: 'QC' }),
      });
      return response.status;
    }, qualityDepartmentId);
    assert.equal(nonOwnerDepartmentStatus, 403, 'A non-owner department lifecycle request was not denied.');
    const nonOwnerInactiveList = await nonOwnerPage.evaluate(async () => {
      const token = sessionStorage.getItem('ecmsToken');
      return (await fetch('/api/departments/inactive', {
        headers: { Authorization: `Bearer ${token}` },
      })).status;
    });
    assert.equal(nonOwnerInactiveList, 403, 'A non-owner can read the inactive department list.');
    const nonOwnerCreateStatus = await nonOwnerPage.evaluate(async () => {
      const token = sessionStorage.getItem('ecmsToken');
      const response = await fetch('/api/departments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ code: 'SEC', name: 'Security' }),
      });
      return response.status;
    });
    assert.equal(nonOwnerCreateStatus, 403, 'A non-owner department creation request was not denied.');
    await nonOwnerPage.close();
    console.log('PASS non-owner cannot see Add department and receives HTTP 403');

    const moduleChecks = [
      { code: 'VEH', name: 'Vehicular & Transport', routes: ['#/fleet'] },
      { code: 'SSR', name: 'SSR (Camera & Telephone Exchange)', routes: ['#/wall'] },
      { code: 'SEC', name: 'Security', routes: ['#/visitors', '#/patrol', '#/secops'] },
      { code: 'ACC', name: 'Accounts & Billing', routes: ['#/accounts'] },
      { code: 'CLER', name: 'Clerical & Office', routes: ['#/clerical'] },
    ];
    const moduleResults = [];
    const navigationCount = await adminPage.evaluate(() => performance.getEntriesByType('navigation').length);
    adminPage.on('console', (message) => {
      if (message.type() === 'error') moduleIssues.push(`console: ${redact(message.text())}`);
    });
    adminPage.on('response', (response) => {
      if (response.status() === 409) {
        moduleIssues.push(`HTTP 409 ${activeModuleRoute}: ${response.request().method()} ${new URL(response.url()).pathname}`);
      }
    });
    adminPage.on('pageerror', (error) => {
      moduleIssues.push(`page error: ${redact(error.message)}`);
    });
    adminPage.on('crash', () => {
      moduleIssues.push('page crashed');
    });
    for (const module of moduleChecks) {
      activeModuleRoute = `${module.code} department creation`;
      await adminPage.locator('#side a[href="#/departments"]').click();
      await adminPage.waitForFunction(() => window.location.hash === '#/departments');
      await adminPage.locator('#department-choice').selectOption(module.code);
      const createDepartmentResponse = adminPage.waitForResponse((response) =>
        new URL(response.url()).pathname === '/api/departments'
        && response.request().method() === 'POST');
      await adminPage.locator('#department-page-form button[type="submit"]').click();
      const createdDepartment = await createDepartmentResponse;
      assert.equal(createdDepartment.status(), 201,
        `${module.code} department creation returned HTTP ${createdDepartment.status()}: ${await createdDepartment.text()}`);
      await adminPage.locator('#deptsel option').filter({ hasText: module.name }).waitFor({ state: 'attached' });
      assert.equal(await adminPage.locator('#deptsel').inputValue(),
        await adminPage.locator('#deptsel option').filter({ hasText: module.name }).getAttribute('value'),
        `${module.code} was created but not selected in the top department dropdown.`);
      for (const href of module.routes) {
        activeModuleRoute = `${module.code} ${href}`;
        const link = adminPage.locator(`#side a[href="${href}"]`);
        await link.waitFor({ state: 'visible' });
        await link.click();
        await adminPage.waitForFunction((expected) => window.location.hash === expected, href);
        if (module.code === 'VEH' && href === '#/fleet') {
          await adminPage.locator('a[href="#/admin/fleet"]').click();
          await adminPage.waitForFunction(() => window.location.hash === '#/admin/fleet');
          await adminPage.locator('#fleet-setup-panel').waitFor({ state: 'visible' });
          assert.equal(await adminPage.locator('#camera-setup-panel').count(), 0,
            'Fleet Setup unexpectedly shows the Camera setup panel.');
          assert.equal(await adminPage.locator('[data-setup-section="trades"]').isVisible(), true,
            'Trades are hidden by default for Vehicular Setup.');
          assert.equal(await adminPage.locator('[data-setup-section="task-fields"]').isVisible(), true,
            'Task custom fields are hidden by default for Vehicular Setup.');
          assert.equal(await adminPage.locator('#ruleBuilder').isVisible(), false,
            'Advanced register rules are visible by default for Vehicular Setup.');
          await adminPage.locator('#toggle-setup-sections').click();
          assert.equal(await adminPage.locator('#ruleBuilder').isVisible(), true,
            'Show all sections did not reveal register rules for Vehicular Setup.');
          await adminPage.locator('#toggle-setup-sections').click();
          assert.equal(await adminPage.locator('#ruleBuilder').isVisible(), false,
            'Show fewer sections did not restore the default Vehicular Setup view.');
          await adminPage.locator('#side a[href="#/fleet"]').click();
          await adminPage.waitForFunction(() => window.location.hash === '#/fleet');
        }
        if (module.code === 'SSR' && href === '#/wall') {
          await adminPage.locator('#setup-camera-wall').waitFor({ state: 'visible' });
          await adminPage.locator('#setup-camera-wall').click();
          await adminPage.waitForFunction(() => [...document.querySelectorAll('.toast')].some((toast) => toast.textContent.includes('Camera Wall is ready')));
          await adminPage.locator('#add-camera').waitFor({ state: 'visible' });
          const cameraDiagnostic = await adminPage.evaluate(async () => {
            const token = sessionStorage.getItem('ecmsToken');
            const headers = { Authorization: `Bearer ${token}` };
            const departments = await (await fetch('/api/departments', { headers })).json();
            const ssr = departments.find((department) => department.code === 'SSR');
            if (!ssr) return { ssr: null };
            const types = await (await fetch(`/api/record-types?dept=${ssr.id}`, { headers })).json();
            const camera = types.find((type) => type.code === 'camera');
            const records = camera
              ? await (await fetch(`/api/records?record_type=${camera.id}&page_size=100`, { headers })).json()
              : { rows: [] };
            return {
              ssr: ssr.code,
              ssrId: ssr.id,
              camera: camera ? {
                id: camera.id,
                code: camera.code,
                fields: camera.fields.map((field) => ({ id: field.id, key: field.key })),
              } : null,
              records: records.rows || [],
            };
          });
          if (!cameraDiagnostic.camera) throw new Error(`Guided Camera setup did not create a camera register: ${JSON.stringify(cameraDiagnostic)}`);
          assert.deepEqual(cameraDiagnostic.camera.fields.map((field) => field.key).sort(),
            ['camera_name', 'location', 'stream_type', 'stream_url', 'status', 'recording', 'last_checked'].sort(),
            'Guided Camera setup did not create all seven fields.');
          assert.equal(cameraDiagnostic.records.length, 0, 'Camera Wall reproduction must begin with zero camera records.');
          assert.equal(await adminPage.locator('#setup-camera-wall').count(), 0,
            'A complete Camera Wall setup card is still visible on the wall.');
          await adminPage.locator('#side a[href="#/admin"]').click();
          await adminPage.waitForFunction(() => window.location.hash === '#/admin');
          await adminPage.locator('#camera-setup-panel').waitFor({ state: 'visible' });
          await adminPage.locator('#camera-setup-panel a[href="#/wall"]').getByText('Add your first camera').waitFor({ state: 'visible' });
          assert.equal(await adminPage.locator('[data-setup-section="essential"]').filter({ hasText: 'Registers' }).isVisible(), true,
            'Registers are hidden by default for a Camera Wall department.');
          assert.equal(await adminPage.locator('[data-setup-section="essential"]').filter({ hasText: 'Employees' }).isVisible(), true,
            'Employees are hidden by default for a Camera Wall department.');
          assert.equal(await adminPage.locator('[data-setup-section="trades"]').isVisible(), false,
            'Trades are shown by default for a Camera Wall department.');
          assert.equal(await adminPage.locator('[data-setup-section="task-fields"]').isVisible(), false,
            'Task workforce fields are shown by default for a Camera Wall department.');
          await adminPage.setViewportSize({ width: 380, height: 844 });
          assert.equal(await adminPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false,
            'Camera Setup overflows horizontally at 380px.');
          await adminPage.setViewportSize({ width: 1360, height: 900 });
          await adminPage.locator('#toggle-setup-sections').click();
          await adminPage.locator('[data-setup-section="trades"]').waitFor({ state: 'visible' });
          await adminPage.locator('#industry-template-card').waitFor({ state: 'visible' });
          await adminPage.locator('#toggle-setup-sections').click();
          await adminPage.locator('[data-setup-section="trades"]').waitFor({ state: 'hidden' });
          assert.equal(await adminPage.locator('#setup-camera-wall').count(), 0,
            'A complete Camera Wall setup card is still visible in Setup.');
          await adminPage.locator('#camera-setup-panel a[href="#/wall"]').click();
          await adminPage.waitForFunction(() => window.location.hash === '#/wall');
          await adminPage.locator('a[href="#/admin/camera"]').click();
          await adminPage.waitForFunction(() => window.location.hash === '#/admin/camera');
          await adminPage.locator('#camera-setup-panel').waitFor({ state: 'visible' });
          await adminPage.locator('#side a[href="#/admin"]').click();
          await adminPage.waitForFunction(() => window.location.hash === '#/admin');
          const streamTypeField = cameraDiagnostic.camera.fields.find((field) => field.key === 'stream_type');
          const removeFieldStatus = await adminPage.evaluate(async (fieldId) => {
            const token = sessionStorage.getItem('ecmsToken');
            const response = await fetch(`/api/fields/${fieldId}`, {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${token}` },
            });
            return response.status;
          }, streamTypeField.id);
          assert.equal(removeFieldStatus, 200, 'Could not create the partial Camera register fixture.');
          const archivedFieldCheckDb = new Database(dbFile);
          try {
            assert.equal(archivedFieldCheckDb.prepare(
              'SELECT COUNT(*) AS count FROM field_defs WHERE record_type_id=? AND key=? AND COALESCE(archived,0)=1',
            ).get(cameraDiagnostic.camera.id, 'stream_type').count, 1,
            'The partial Camera register fixture did not archive Stream Type.');
          } finally { archivedFieldCheckDb.close(); }
          await adminPage.locator('#side a[href="#/wall"]').click();
          await adminPage.waitForFunction(() => window.location.hash === '#/wall');
          await adminPage.locator('#setup-camera-wall').waitFor({ state: 'visible' });
          await adminPage.locator('a[href="#/admin/camera"]').click();
          await adminPage.waitForFunction(() => window.location.hash === '#/admin/camera');
          await adminPage.locator('#camera-setup-panel').waitFor({ state: 'visible' });
          await adminPage.locator('#side a[href="#/admin"]').click();
          await adminPage.waitForFunction(() => window.location.hash === '#/admin');
          await adminPage.locator('#setup-camera-wall').waitFor({ state: 'visible' });
          const restoredFieldResponse = adminPage.waitForResponse((response) =>
            new URL(response.url()).pathname === `/api/fields/${streamTypeField.id}/restore`
            && response.request().method() === 'POST'
          );
          await adminPage.locator('#setup-camera-wall').click();
          const restoredField = await restoredFieldResponse;
          assert.equal(restoredField.status(), 200,
            `Guided setup did not restore the archived Stream Type field: HTTP ${restoredField.status()} ${await restoredField.text()}`);
          await adminPage.locator('#setup-camera-wall').waitFor({ state: 'detached' });
          const repairedCamera = await adminPage.evaluate(async () => {
            const token = sessionStorage.getItem('ecmsToken');
            const departments = await (await fetch('/api/departments', { headers: { Authorization: `Bearer ${token}` } })).json();
            const ssr = departments.find((department) => department.code === 'SSR');
            const types = await (await fetch(`/api/record-types?dept=${ssr.id}`, { headers: { Authorization: `Bearer ${token}` } })).json();
            const camera = types.find((type) => type.code === 'camera');
            return camera?.fields.map((field) => ({ id: field.id, key: field.key })) || [];
          });
          assert.deepEqual(repairedCamera.map((field) => field.key).sort(),
            ['camera_name', 'location', 'stream_type', 'stream_url', 'status', 'recording', 'last_checked'].sort(),
            'Guided setup did not restore the missing field without duplicating fields.');
          assert.equal(repairedCamera.find((field) => field.key === 'camera_name').id,
            cameraDiagnostic.camera.fields.find((field) => field.key === 'camera_name').id,
            'Guided setup replaced an existing camera field instead of preserving it.');
          await adminPage.locator('#side a[href="#/wall"]').click();
          await adminPage.waitForFunction(() => window.location.hash === '#/wall');
          await adminPage.locator('#add-camera').waitFor({ state: 'visible' });
          let releaseHealthResponse;
          let signalHealthRequest;
          const healthRequestStarted = new Promise((resolve) => { signalHealthRequest = resolve; });
          const healthResponseGate = new Promise((resolve) => { releaseHealthResponse = resolve; });
          await adminPage.route('**/api/ssr/cameras/health', async (route) => {
            signalHealthRequest();
            await healthResponseGate;
            await route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({
                department_id: cameraDiagnostic.ssrId,
                rows: [{
                  camera_name: 'Delayed health response',
                  status: 'online',
                  http_status: 200,
                  latency_ms: 12,
                  error_note: null,
                  fault_task_id: null,
                  checked_at: '2026-03-01T00:00:00.000Z',
                }],
              }),
            });
          });
          try {
            await adminPage.locator('#side a[href="#/admin"]').click();
            await adminPage.waitForFunction(() => window.location.hash === '#/admin');
            await adminPage.locator('#side a[href="#/wall"]').click();
            await adminPage.waitForFunction(() => window.location.hash === '#/wall');
            await healthRequestStarted;
            await adminPage.locator('#add-camera').waitFor({ state: 'visible' });
            assert.equal(await adminPage.locator('#camera-health-status').innerText(), 'Health checks loading…',
              'Camera Wall waited for health data or failed to expose its pending state.');
            releaseHealthResponse();
            await adminPage.locator('#camera-health').getByText('Delayed health response').waitFor({ state: 'visible' });
            assert.equal(await adminPage.locator('#camera-health-status').innerText(), 'Health checks updated',
              'The delayed health response did not update its status badge.');
          } finally {
            releaseHealthResponse();
            await adminPage.unroute('**/api/ssr/cameras/health');
          }
          const ownerSsrDb = new Database(dbFile);
          try {
            ownerSsrDb.prepare('UPDATE users SET department_id=? WHERE username IN (?,?)')
              .run(cameraDiagnostic.ssrId, owner.username, 'setup.head');
          } finally { ownerSsrDb.close(); }

          const cameraWallCounts = {
            opens: 0,
            immediateEmptyState: 0,
            immediateAddButton: 0,
            immediateSetupCard: 0,
            settledEmptyState: 0,
            settledAddButton: 0,
            settledSetupCard: 0,
          };
          for (let open = 0; open < 20; open += 1) {
            activeModuleRoute = `SSR Camera Wall reproduction ${open + 1}`;
            if (open % 3 === 0) {
              await adminPage.goto(`${baseUrl}/#/wall`, { waitUntil: 'domcontentloaded' });
              await adminPage.locator('#side').waitFor({ state: 'visible' });
            } else if (open % 3 === 1) {
              await adminPage.evaluate(() => { window.location.hash = '#/live'; });
              await adminPage.waitForFunction(() => window.location.hash === '#/live');
              await adminPage.locator('#view > [data-route-generation] > *').first().waitFor({ state: 'visible' });
              await adminPage.locator('#side a[href="#/wall"]').click();
              await adminPage.waitForFunction(() => window.location.hash === '#/wall');
            } else {
              const switchDepartment = async (name) => {
                const option = adminPage.locator('#deptsel option').filter({ hasText: name }).first();
                const id = await option.getAttribute('value');
                const configResponse = adminPage.waitForResponse((response) =>
                  new URL(response.url()).pathname === `/api/departments/${id}/config` && response.status() === 200);
                await adminPage.locator('#deptsel').selectOption(id);
                await configResponse;
                await adminPage.locator('.title').filter({ hasText: name }).waitFor({ state: 'visible' });
              };
              await switchDepartment(open % 2 ? 'Admin' : 'Vehicular & Transport');
              await switchDepartment('SSR (Camera & Telephone Exchange)');
              await adminPage.locator('#side a[href="#/wall"]').click();
              await adminPage.waitForFunction(() => window.location.hash === '#/wall');
            }
            await adminPage.locator('#view > [data-route-generation] > *').first().waitFor({ state: 'visible' });
            cameraWallCounts.opens += 1;
            if (await adminPage.locator('#add-camera').count()) cameraWallCounts.immediateAddButton += 1;
            if (/No cameras registered yet/i.test(await adminPage.locator('#view > [data-route-generation]').innerText())) {
              cameraWallCounts.immediateEmptyState += 1;
            }
            if (await adminPage.locator('#setup-camera-wall').count()) cameraWallCounts.immediateSetupCard += 1;
            await adminPage.locator('#add-camera').waitFor({ state: 'visible' });
            const wallText = await adminPage.locator('#view > [data-route-generation]').innerText();
            if (/No cameras registered yet/i.test(wallText)) cameraWallCounts.settledEmptyState += 1;
            if (await adminPage.locator('#add-camera').isVisible()) cameraWallCounts.settledAddButton += 1;
            if (await adminPage.locator('#setup-camera-wall').count()) cameraWallCounts.settledSetupCard += 1;
            assert.match(wallText, /No cameras registered yet/i,
              `Camera Wall open ${open + 1} did not show the empty state after loading.`);
          }
          console.log(`CAMERA WALL 20-OPEN COUNTS ${JSON.stringify(cameraWallCounts)}`);
          assert.equal(cameraWallCounts.settledEmptyState, 20, 'Camera Wall empty-state did not render on all 20 opens.');
          assert.equal(cameraWallCounts.settledAddButton, 20, 'Add your first camera was not present on all 20 opens.');
          assert.equal(cameraWallCounts.settledSetupCard, 0, 'A complete Camera Wall setup card appeared on the wall.');
          const ssrHeadContext = await browser.newContext({
            viewport: { width: 1360, height: 900 },
            serviceWorkers: 'block',
          });
          try {
            const ssrHeadPage = await ssrHeadContext.newPage();
            await ssrHeadPage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
            await ssrHeadPage.locator('#lf').waitFor({ state: 'visible' });
            await ssrHeadPage.getByLabel('Username').fill('setup.head');
            await ssrHeadPage.getByLabel('Password').fill(headPassword);
            await ssrHeadPage.getByRole('button', { name: 'Log in', exact: true }).click();
            await ssrHeadPage.locator('#side a[href="#/wall"]').waitFor({ state: 'visible' });
            await ssrHeadPage.locator('#side a[href="#/wall"]').click();
            await ssrHeadPage.waitForFunction(() => window.location.hash === '#/wall');
            await ssrHeadPage.locator('#add-camera').waitFor({ state: 'visible' });
            assert.equal(await ssrHeadPage.locator('#setup-camera-wall').count(), 0,
              'A non-owner sees the owner-only Camera Wall setup card.');
            assert.match(await ssrHeadPage.locator('#view > [data-route-generation]').innerText(),
              /No cameras registered yet/i, 'SSR department head does not see the same empty state.');
          } finally {
            await ssrHeadContext.close();
          }
          console.log('PASS non-owner SSR department head sees empty wall without owner setup controls');

          await adminPage.locator('#add-camera').click();
          await adminPage.locator('#add').waitFor({ state: 'visible' });
          await adminPage.locator('#add').click();
          await adminPage.locator('#rf').waitFor({ state: 'visible' });
          await adminPage.locator('#rf [name="cf_camera_name"]').fill('Main Gate');
          await adminPage.locator('#rf [name="cf_stream_type"]').selectOption('snapshot');
          await adminPage.locator('#rf [name="cf_stream_url"]').fill('http://127.0.0.1:3280/camera-snapshot.jpg');
          await adminPage.locator('#rf [name="cf_status"]').selectOption('Online');
          await adminPage.locator('#rf button[type="submit"]').click();
          await adminPage.locator('.toast').last().waitFor({ state: 'visible' });
          await adminPage.locator('#side a[href="#/wall"]').click();
          await adminPage.waitForFunction(() => window.location.hash === '#/wall');
        }
        const view = adminPage.locator('#view > [data-route-generation]');
        await view.locator(':scope > *').first().waitFor({ state: 'visible' });
        const text = await view.innerText();
        const errorCard = text.split('\n')[0].startsWith('⚠️');
        if (module.code === 'SSR' && href === '#/wall') {
          assert.match(text, /Main Gate/,
            'SSR Camera Wall did not show the snapshot camera record added through guided setup.');
        }
        moduleResults.push({ code: module.code, route: href, errorCard, text: errorCard ? text.split('\n')[0] : '' });
      }
    }
    assert.equal(await adminPage.evaluate(() => performance.getEntriesByType('navigation').length), navigationCount,
      'Creating departments unexpectedly reloaded the page.');
    const ssrDepartmentId = await adminPage.locator('#deptsel option').filter({ hasText: 'SSR (Camera & Telephone Exchange)' }).getAttribute('value');
    assert(ssrDepartmentId, 'The SSR department fixture is missing for Urdu field-label checks.');
    const ssrConfigResponse = adminPage.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/departments/${ssrDepartmentId}/config`);
    await adminPage.locator('#deptsel').selectOption(ssrDepartmentId);
    await ssrConfigResponse;
    await adminPage.locator('#side a[href="#/admin"]').click();
    await adminPage.waitForFunction(() => window.location.hash === '#/admin');
    await adminPage.locator('#langbtn').click();
    const addFieldUrduInput = adminPage.locator('.addfield [name="label_ur"]').first();
    assert.equal(await addFieldUrduInput.getAttribute('dir'), 'rtl', 'Add field Urdu label is not right-to-left.');
    assert.equal(await addFieldUrduInput.getAttribute('placeholder'), 'مثلاً کیمرے کا نام',
      'Add field Urdu label is missing its example placeholder.');
    const cameraNameField = adminPage.locator('[data-field-key="camera_name"]');
    await cameraNameField.waitFor({ state: 'visible' });
    await cameraNameField.click();
    const cameraNameRibbon = adminPage.locator('.field-ribbon').filter({ has: adminPage.locator('[name="ribbon-label-ur"]') });
    await cameraNameRibbon.locator('[name="ribbon-label-ur"]').fill('کیمرے کا نام');
    await adminPage.locator('#field-live-preview label').getByText('کیمرے کا نام', { exact: false }).waitFor({ state: 'visible' });
    const saveCameraUrduLabel = adminPage.waitForResponse((response) =>
      new URL(response.url()).pathname.match(/\/api\/fields\/\d+$/)
      && response.request().method() === 'PUT');
    await cameraNameRibbon.locator('[data-ribbon-save]').click();
    assert.equal((await saveCameraUrduLabel).status(), 200, 'Field ribbon did not save its Urdu label.');
    await adminPage.locator('[data-field-key="camera_name"]').getByText('کیمرے کا نام', { exact: true }).waitFor({ state: 'visible' });
    const cameraRegisterLink = adminPage.locator('#side a[href^="#/rec/"]').filter({ hasText: 'Camera' }).first();
    await cameraRegisterLink.waitFor({ state: 'visible' });
    const cameraRegisterHref = await cameraRegisterLink.getAttribute('href');
    await cameraRegisterLink.click();
    await adminPage.waitForFunction((href) => window.location.hash === href, cameraRegisterHref);
    await adminPage.locator('#view th').getByText('کیمرے کا نام', { exact: true }).waitFor({ state: 'visible' });
    await adminPage.locator('#add').click();
    await adminPage.locator('#rf [data-custom-field="camera_name"] label').getByText('کیمرے کا نام', { exact: false }).waitFor({ state: 'visible' });
    await adminPage.locator('.modal-bg .x').click();
    await adminPage.locator('#langbtn').click();
    await adminPage.locator('#view th').getByText('Camera Name', { exact: true }).waitFor({ state: 'visible' });
    await adminPage.locator('#add').click();
    await adminPage.locator('#rf [data-custom-field="camera_name"] label').getByText('Camera Name', { exact: false }).waitFor({ state: 'visible' });
    await adminPage.locator('.modal-bg .x').click();
    console.log('PASS Urdu field labels in Add field, ribbon preview, record forms and tables with English fallback');

    await adminPage.locator('#side a[href="#/departments"]').click();
    const supplyDepartmentId = await adminPage.locator('#deptsel option').filter({ hasText: 'Supply, Store & Logistics' }).getAttribute('value');
    assert(supplyDepartmentId, 'The revived Supply department is missing before lifecycle tests.');
    await adminPage.locator('#deptsel').selectOption(supplyDepartmentId);
    await adminPage.waitForFunction(() => window.location.hash === '#/live');
    await adminPage.locator('#side a[href="#/departments"]').click();
    const deactivateSupplyResponse = adminPage.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/departments/${supplyDepartmentId}/active`
      && response.request().method() === 'PUT');
    await adminPage.locator(`[data-department-deactivate="${supplyDepartmentId}"]`).click();
    assert.equal((await deactivateSupplyResponse).status(), 200,
      'Owner could not deactivate an unused department by typing its code.');
    await adminPage.locator('#deptsel option').filter({ hasText: 'Supply, Store & Logistics' }).waitFor({ state: 'detached' });
    await adminPage.locator(`[data-department-revive="${supplyDepartmentId}"]`).waitFor({ state: 'attached' });
    assert.equal(await adminPage.locator('#side a[href="#/supply"]').count(), 0,
      'The selected active department sidebar still exposed the inactive Supply module.');
    await adminPage.keyboard.press('Control+k');
    await adminPage.locator('#global-search').fill('Supply, Store & Logistics');
    assert.equal(await adminPage.locator('[data-search-department]').count(), 0,
      'Ctrl+K search included an inactive department.');
    await adminPage.locator('.modal .x').click();
    await adminPage.locator('#side a[href="#/admin"]').click();
    await adminPage.waitForFunction(() => window.location.hash === '#/admin');
    await adminPage.locator('#toggle-setup-sections').click();
    await adminPage.locator('#industry-template-card').waitFor({ state: 'visible' });
    await adminPage.locator('[data-template-preview="workshop-fleet"]').click();
    await adminPage.locator('.modal').waitFor({ state: 'visible' });
    await adminPage.locator('.modal').getByText('Inactive · revive to apply', { exact: true }).waitFor({ state: 'visible' });
    const reviveSupplyForTemplate = adminPage.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/departments/${supplyDepartmentId}/active`
      && response.request().method() === 'PUT');
    await adminPage.getByRole('button', { name: 'Apply template', exact: true }).click();
    assert.equal((await reviveSupplyForTemplate).status(), 200,
      'Applying an industry template did not offer to revive its matching inactive department.');
    await adminPage.locator('.modal').waitFor({ state: 'detached' });
    const departmentCountAfterFirstApply = await adminPage.locator('#deptsel option').count();
    await adminPage.locator('#toggle-setup-sections').click();
    await adminPage.locator('#industry-template-card').waitFor({ state: 'visible' });
    await adminPage.locator('[data-template-preview="workshop-fleet"]').click();
    await adminPage.locator('.modal').waitFor({ state: 'visible' });
    await adminPage.getByRole('button', { name: 'Apply template', exact: true }).click();
    await adminPage.locator('.modal').waitFor({ state: 'detached' });
    const departmentCountAfterSecondApply = await adminPage.locator('#deptsel option').count();
    assert.equal(departmentCountAfterSecondApply, departmentCountAfterFirstApply,
      'Applying the same industry template twice changed the department list.');
    console.log('PASS industry template preview and repeated idempotent apply');
    assert.equal(moduleIssues.length, 0, `New-module pages had browser errors: ${moduleIssues.join('; ')}`);
    for (const result of moduleResults) {
      if (result.errorCard) {
        console.log(`FOUND BUG ${result.code} ${result.route}: ${redact(result.text)}`);
      } else {
        console.log(`PASS new department route ${result.code} ${result.route} rendered without an application error`);
      }
    }

    console.log(`UI smoke suite passed: 6 flow groups, 11 owner routes, ${Date.now() - startedAt}ms.`);
  } finally {
    const cleanupErrors = [];
    if (context) {
      try { await context.close(); } catch { cleanupErrors.push('browser context'); }
    }
    if (browser) {
      try { await browser.close(); } catch { cleanupErrors.push('browser'); }
    }
    try { await stopServer(child); } catch { cleanupErrors.push('server process'); }
    try { await cleanTestFiles(); } catch { cleanupErrors.push('temporary files'); }
    if (cleanupErrors.length) throw new Error(`UI test cleanup failed: ${cleanupErrors.join(', ')}.`);
  }
}

main().catch((error) => {
  console.error(`UI smoke test failed: ${redact(error.message)}`);
  process.exitCode = 1;
});
