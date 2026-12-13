'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.ECMS_SKIP_ENV_FILE = '1';
require('../server/config');
for (const key of Object.keys(process.env)) {
  if (key.startsWith('SUPABASE_')) process.env[key] = '';
}
process.env.DB_BACKEND = 'sqlite';
process.env.DB_FILE = ':memory:';

function findBrowser() {
  if (process.env.ECMS_BROWSER_EXECUTABLE_PATH) {
    const configured = path.resolve(process.env.ECMS_BROWSER_EXECUTABLE_PATH);
    if (!fs.existsSync(configured)) throw new Error(`ECMS_BROWSER_EXECUTABLE_PATH does not exist: ${configured}`);
    return configured;
  }
  const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
  const candidates = roots.flatMap((root) => [
    path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ]);
  return candidates.find((candidate) => fs.existsSync(candidate));
}

const executablePath = findBrowser();
if (!executablePath) {
  const message = 'SKIPPED rendered-DOM label audit: installed Chrome/Edge not found; set ECMS_BROWSER_EXECUTABLE_PATH.';
  if (process.env.CI === '1') {
    console.error(`${message} CI requires a browser.`);
    process.exitCode = 1;
  } else {
    console.log(message);
  }
  process.exit();
}

const privateDocumentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecms-label-audit-documents-'));
process.env.PRIVATE_DOCUMENT_DIR = privateDocumentDir;
process.env.PRIVATE_MEDIA_DIR = path.join(os.tmpdir(), `ecms-label-audit-media-${process.pid}`);
const captureScreenshots = process.argv.includes('--screenshots');
const screenshotDir = path.join(__dirname, '..', 'docs', 'screenshots');

function auditPwaAssets() {
  const publicDir = path.join(__dirname, '..', 'public');
  const manifest = JSON.parse(fs.readFileSync(path.join(publicDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.id, '/');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.lang, 'en');
  assert.equal(manifest.theme_color, '#1F3A5F');
  assert.equal(manifest.background_color, '#f4f6f9');
  assert.equal(manifest.short_name, 'ECMS');
  assert.equal(manifest.name, 'ECMS - Enterprise Command & Management System');
  const expectedIcons = new Map([
    ['/icons/icon-192.png', 192],
    ['/icons/icon-512.png', 512],
    ['/icons/icon-maskable-512.png', 512],
  ]);
  for (const [src, size] of expectedIcons) {
    const icon = manifest.icons.find((entry) => entry.src === src);
    assert(icon, `Manifest is missing ${src}`);
    assert.equal(icon.type, 'image/png');
    const png = fs.readFileSync(path.join(publicDir, src.slice(1)));
    assert.equal(png.toString('ascii', 1, 4), 'PNG', `${src} is not PNG`);
    assert.equal(png.readUInt32BE(16), size, `${src} has the wrong width`);
    assert.equal(png.readUInt32BE(20), size, `${src} has the wrong height`);
    assert.equal(icon.sizes, `${size}x${size}`);
  }
  assert(manifest.icons.find((icon) => icon.src === '/icons/icon-maskable-512.png').purpose.includes('maskable'));
  const appleTouchIcon = fs.readFileSync(path.join(publicDir, 'icons', 'apple-touch-icon.png'));
  assert.equal(appleTouchIcon.toString('ascii', 1, 4), 'PNG');
  assert.equal(appleTouchIcon.readUInt32BE(16), 180);
  assert.equal(appleTouchIcon.readUInt32BE(20), 180);
  const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  assert(html.includes('rel="apple-touch-icon"'));
  assert(html.includes('sizes="180x180"'));
  assert(html.includes('href="/icons/favicon.svg"'));
  const themeColor = html.match(/<meta name="theme-color" content="([^"]+)">/);
  assert(themeColor && themeColor[1] === manifest.theme_color);
  const serviceWorker = fs.readFileSync(path.join(publicDir, 'sw.js'), 'utf8');
  for (const src of [...expectedIcons.keys(), '/icons/apple-touch-icon.png', '/icons/favicon.svg']) {
    assert(serviceWorker.includes(`'${src}'`), `Service worker shell is missing ${src}`);
  }
  console.log('  PASS PWA manifest fields and PNG/SVG icon assets');
}

function auditPage(page, screen) {
  return page.evaluate((screenName) => {
    const isVisible = (element) => {
      if (element.hidden || element.closest('[hidden]')) return false;
      const style = getComputedStyle(element);
      return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
    };
    const labelsWithoutControls = Array.from(document.querySelectorAll('label'))
      .filter((label) => !label.control && !label.querySelector('input,select,textarea'))
      .map((label) => `label "${label.textContent.trim()}" has no associated control`);
    const controlsWithoutNames = Array.from(document.querySelectorAll('input,select,textarea'))
      .filter((control) => {
        if (control.type === 'hidden' || !isVisible(control)) return false;
        const hasLabel = Boolean(control.labels && control.labels.length);
        const hasAriaLabel = Boolean(control.getAttribute('aria-label')?.trim());
        const ids = (control.getAttribute('aria-labelledby') || '').trim().split(/\s+/).filter(Boolean);
        const hasAriaLabelledby = ids.length > 0 && ids.every((id) => {
          const label = document.getElementById(id);
          return label && label.textContent.trim();
        });
        return !hasLabel && !hasAriaLabel && !hasAriaLabelledby;
      })
      .map((control) => `${control.tagName.toLowerCase()}${control.id ? `#${control.id}` : ''}${control.name ? `[name="${control.name}"]` : ''} ${control.outerHTML.slice(0, 240)} has no accessible label`);
    return { screenName, labelsWithoutControls, controlsWithoutNames };
  }, screen).then((result) => {
    const issues = [...result.labelsWithoutControls, ...result.controlsWithoutNames];
    if (issues.length) throw new Error(`${screen}: rendered-DOM label audit failed:\n${issues.map((issue) => `  - ${issue}`).join('\n')}`);
    console.log(`  PASS rendered-DOM label audit: ${screen}`);
  });
}

async function closeModal(page) {
  const closeButton = page.locator('.modal-bg .x');
  if (await closeButton.count()) await closeButton.last().click();
}

async function scrollBelowHeader(locator) {
  await locator.evaluate((element) => {
    element.scrollIntoView({ block: 'start' });
    const headerHeight = document.querySelector('.top')?.getBoundingClientRect().height || 0;
    window.scrollBy(0, -headerHeight);
  });
}

async function openNavigation(page, href) {
  const link = page.locator(`#side a[href="${href}"]`).first();
  const menu = page.locator('#menu');
  if (await menu.isVisible()) {
    const sideIsOpen = await page.locator('#side').evaluate((side) => side.classList.contains('open'));
    if (!sideIsOpen) await menu.click();
  }
  await link.click();
  await page.waitForTimeout(100);
}

async function saveScreenshot(page, name) {
  const destination = path.join(screenshotDir, name);
  await page.evaluate(() => {
    document.activeElement?.blur();
    document.querySelector('#toasts')?.replaceChildren();
  });
  await page.screenshot({ path: destination, animations: 'disabled' });
  const png = await fs.promises.readFile(destination);
  if (png.toString('ascii', 1, 4) !== 'PNG'
    || png.readUInt32BE(16) !== 780 || png.readUInt32BE(20) !== 1688) {
    throw new Error(`${name} must be a 780×1688 PNG (390×844, device scale factor 2).`);
  }
  console.log(`  PASS mobile screenshot: ${name} (780×1688)`);
}

(async () => {
  auditPwaAssets();
  const { chromium } = require('playwright');
  const { start } = require('../server');
  const server = await start(0);
  let browser;
  try {
    browser = await chromium.launch({ executablePath, headless: process.env.ECMS_HEADED !== '1' });
    const context = await browser.newContext({
      viewport: captureScreenshots ? { width: 390, height: 844 } : { width: 1360, height: 800 },
      isMobile: captureScreenshots,
      deviceScaleFactor: captureScreenshots ? 2 : 1,
    });
    const page = await context.newPage();
    const base = `http://127.0.0.1:${server.address().port}`;
    const cspConsoleErrors = [];
    page.on('console', (message) => {
      if (message.type() === 'error' && /content security policy|violates the following/i.test(message.text())) {
        cspConsoleErrors.push(message.text());
      }
    });
    await page.goto(base);
    await auditPage(page, 'login');
    if (await page.locator('.demo').count() || (await page.locator('body').innerText()).includes('Demo logins')) {
      throw new Error('Production login screen still contains demo login hints');
    }

    const loginCheckContext = await browser.newContext({ viewport: { width: 380, height: 844 } });
    try {
      await loginCheckContext.addInitScript(() => {
        const key = 'ecmsCspViolations';
        const violations = JSON.parse(sessionStorage.getItem(key) || '[]');
        document.addEventListener('securitypolicyviolation', (event) => {
          violations.push(event.violatedDirective);
          sessionStorage.setItem(key, JSON.stringify(violations));
        });
      });
      const loginCheckPage = await loginCheckContext.newPage();
      loginCheckPage.on('console', (message) => {
        if (message.type() === 'error' && /content security policy|violates the following/i.test(message.text())) {
          cspConsoleErrors.push(message.text());
        }
      });
      await loginCheckPage.goto(base);
      if (await loginCheckPage.locator('.demo').count()
        || (await loginCheckPage.locator('body').innerText()).includes('Demo logins')) {
        throw new Error('Fresh login screen still contains demo login hints');
      }
      const horizontalOverflow = await loginCheckPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      if (horizontalOverflow) throw new Error('Login screen overflows horizontally at 380px');
      await loginCheckPage.locator('#login-username').fill('owner');
      await loginCheckPage.locator('#login-password').fill('owner123');
      await loginCheckPage.locator('#lf button[type="submit"]').click();
      await loginCheckPage.locator('#logout').waitFor({ timeout: 10000 });
      await loginCheckPage.locator('#menu').click();
      await loginCheckPage.locator('#logout').click();
      await loginCheckPage.locator('#lf').waitFor({ timeout: 10000 });
      await loginCheckPage.reload({ waitUntil: 'domcontentloaded' });
      await loginCheckPage.locator('#lf').waitFor({ timeout: 10000 });
      if (await loginCheckPage.locator('#logout').count()
        || await loginCheckPage.locator('.demo').count()
        || (await loginCheckPage.locator('body').innerText()).includes('Demo logins')) {
        throw new Error('Logout/reload did not return to a clean login screen');
      }
      const cspViolations = await loginCheckPage.evaluate(() =>
        JSON.parse(sessionStorage.getItem('ecmsCspViolations') || '[]'));
      if (cspViolations.length || cspConsoleErrors.length) {
        throw new Error(`CSP violations detected: ${cspViolations.length + cspConsoleErrors.length}`);
      }
      console.log('  PASS clean login, normal login/logout/reload, 380px layout, and zero CSP violations');
    } finally {
      await loginCheckContext.close();
    }

    await page.locator('#login-username').fill('owner');
    await page.locator('#login-password').fill('owner123');
    await page.locator('#lf button[type="submit"]').click();
    await page.locator('#side').waitFor();
    const browserManifest = await page.evaluate(async () => {
      const response = await fetch(document.querySelector('link[rel="manifest"]').href);
      return { status: response.status, manifest: await response.json() };
    });
    if (browserManifest.status !== 200 || browserManifest.manifest.name !== 'ECMS - Enterprise Command & Management System') {
      throw new Error(`Browser did not load the PWA manifest: ${JSON.stringify(browserManifest)}`);
    }
    const installEventPrevented = await page.evaluate(() => {
      const event = new Event('beforeinstallprompt', { cancelable: true });
      event.prompt = async () => { window.__installPromptCalled = true; };
      event.userChoice = Promise.resolve({ outcome: 'accepted', platform: 'test' });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    });
    if (!installEventPrevented) throw new Error('Install prompt was not deferred by the app');
    await page.locator('#install-app').waitFor({ timeout: 5000 });
    await page.locator('#install-app').click();
    await page.waitForFunction(() => window.__installPromptCalled === true);
    if (await page.locator('#install-app').count()) throw new Error('Install action left a stale prompt button visible');
    await page.evaluate(() => {
      const event = new Event('beforeinstallprompt', { cancelable: true });
      event.prompt = async () => {};
      event.userChoice = Promise.resolve({ outcome: 'accepted', platform: 'test' });
      window.dispatchEvent(event);
    });
    await page.locator('#install-app').waitFor({ timeout: 5000 });
    await page.evaluate(() => window.dispatchEvent(new Event('appinstalled')));
    if (await page.locator('#install-app').count()) throw new Error('Installed app event did not hide the install button');
    console.log('  PASS install button appears only for a deferred prompt and hides after use');

    const departmentSelect = page.locator('#deptsel');
    if (await departmentSelect.count()) await departmentSelect.selectOption({ label: 'Technical' });
    await openNavigation(page, '#/admin');
    await page.locator('#toggle-setup-sections').click();
    await page.locator('#ruleBuilder').waitFor();
    await auditPage(page, 'Setup');
    await auditPage(page, 'field editor');
    await auditPage(page, 'rule builder');
    if (captureScreenshots) {
      await page.evaluate(() => window.scrollTo(0, 0));
      await saveScreenshot(page, 'setup-mobile-390.png');
    }

    const presetForm = page.locator('#presetForm');
    await presetForm.locator('select').selectOption('tradesman-job-card');
    await presetForm.locator('button[type="submit"],button:not([type])').click();
    const presetLink = page.locator('#side a[href^="#/rec/"]').filter({ hasText: 'Tradesman Job Card' }).first();
    await presetLink.waitFor();
    const registerHref = await presetLink.getAttribute('href');
    if (captureScreenshots) {
      const ruleBuilder = page.locator('#ruleBuilder');
      await ruleBuilder.locator('[name="record_type_id"]').selectOption(registerHref.split('/').pop());
      await ruleBuilder.locator('[name="name"]').fill('Open job 3-day follow-up');
      await ruleBuilder.locator('[name="status_field"]').selectOption('status');
      await ruleBuilder.locator('[name="status_value"]').fill('Open');
      await ruleBuilder.locator('[name="days"]').fill('3');
      await ruleBuilder.locator('[name="action_text"]').fill('Follow up: {{job}}');
      const presetEditor = page.locator('.addfield[data-scope="record"]').last();
      await presetEditor.waitFor();
      await presetEditor.evaluate((form) => form.parentElement.scrollIntoView({ block: 'start' }));
      await saveScreenshot(page, 'tradesman-job-card-preset-mobile-390.png');
      await presetEditor.scrollIntoViewIfNeeded();
      await saveScreenshot(page, 'field-editor-mobile-390.png');
      await scrollBelowHeader(ruleBuilder);
      await saveScreenshot(page, 'rule-builder-mobile-390.png');
    }
    await openNavigation(page, registerHref);
    await page.locator('#saved-view').waitFor();
    await auditPage(page, 'register list');

    await page.locator('#add').click();
    await page.locator('#rf').waitFor();
    await auditPage(page, 'record form');
    if (captureScreenshots) await saveScreenshot(page, 'record-page-mobile-390.png');
    await page.locator('#rf [name="cf_job"]').fill('Label audit sample job');
    await page.locator('#rf [name="cf_status"]').selectOption({ label: 'Open' });
    await page.locator('#rf [name="cf_hours"]').fill('8');
    await page.locator('#rf [name="cf_rate"]').fill('25');
    await page.locator('#rf button[type="submit"]').click();
    await page.locator('.modal-bg').waitFor({ state: 'detached' });
    await page.locator('[data-e]').first().waitFor();

    await page.locator('#save-view').click();
    await page.locator('#save-register-view').waitFor();
    await auditPage(page, 'saved-view modal');
    await page.locator('#saved-register-view-name').fill('Label audit view');
    await page.locator('#save-register-view button[type="submit"],#save-register-view button:not([type])').click();
    await page.locator('#saved-view option').filter({ hasText: 'Label audit view' }).waitFor({ state: 'attached' });
    if (captureScreenshots) await saveScreenshot(page, 'register-list-saved-view-mobile-390.png');
    await page.locator('#toggle-board').click();
    await auditPage(page, 'register board');
    if (captureScreenshots) await saveScreenshot(page, 'register-board-mobile-390.png');

    await page.locator('[data-e]').first().click();
    await page.locator('#rf').waitFor();
    await auditPage(page, 'record form');
    await closeModal(page);

    await page.locator('#import-csv').click();
    await page.locator('#register-import').waitFor();
    await auditPage(page, 'import wizard');
    if (captureScreenshots) await saveScreenshot(page, 'import-wizard-mobile-390.png');
    await closeModal(page);

    await page.evaluate(async () => {
      const token = sessionStorage.getItem('ecmsToken');
      const request = async (method, url, body) => {
        const response = await fetch(url, {
          method,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(`${method} ${url} failed (${response.status}): ${data.error || ''}`);
        return data;
      };
      const departments = await request('GET', '/api/departments');
      const technical = departments.find((department) => department.code === 'TECH');
      const employees = await request('GET', `/api/users?dept=${technical.id}`);
      const employee = employees.find((user) => user.username === 'tech.elec');
      const definitions = [
        { label: 'Browser audit expired', view_roles: ['owner', 'head'], offset: -1 },
        { label: 'Browser audit soon', view_roles: ['owner', 'head'], offset: 7 },
        { label: 'Browser audit head-only', view_roles: ['head'], offset: -1 },
      ];
      const values = {};
      for (const definition of definitions) {
        const field = await request('POST', '/api/fields', {
          department_id: technical.id,
          scope: 'employee',
          label: definition.label,
          type: 'date',
          view_roles: definition.view_roles,
        });
        const expiryDate = new Date();
        expiryDate.setUTCDate(expiryDate.getUTCDate() + definition.offset);
        values[field.key] = expiryDate.toISOString().slice(0, 10);
      }
      await request('PUT', `/api/users/${employee.id}/custom`, { data: values });
    });
    await page.locator('#deptsel').selectOption({ label: 'Technical' });
    await openNavigation(page, '#/admin');
    const employeeRow = page.locator('table tr').filter({ hasText: 'tech.elec' }).last();
    await employeeRow.waitFor();
    const employeeRowText = (await employeeRow.innerText()).replace(/\s+/g, ' ');
    if (!employeeRowText.includes('Expired · Browser audit expired')
      || !employeeRowText.includes('Expiring soon · Browser audit soon')
      || employeeRowText.includes('Browser audit head-only')) {
      throw new Error(`Employee expiry badges did not respect field view permissions: ${employeeRowText}`);
    }
    console.log('  PASS employee expiry badges respect employee-field view permission');

    await page.locator('#deptsel').selectOption({ label: 'Clerical & Office' });
    await page.locator('#side a[href="#/clerical"]').waitFor();
    await page.evaluate(async () => {
      const response = await fetch('/api/clerical/templates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionStorage.getItem('ecmsToken')}` },
        body: JSON.stringify({
          code: 'LABEL_AUDIT_TEMPLATE',
          name: 'Label audit document',
          fields: [{ key: 'subject', label: 'Subject', type: 'text', required: true, max_length: 120 }],
          body: 'Subject: {{subject}}',
        }),
      });
      if (!response.ok && response.status !== 409) throw new Error(`Could not create clerical audit template: ${response.status}`);
    });
    await openNavigation(page, '#/clerical');
    await page.locator('#clerical-document-form').waitFor();
    await auditPage(page, 'clerical document form');
    await page.evaluate(async () => {
      const token = sessionStorage.getItem('ecmsToken');
      const response = await fetch('/api/me', { headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error('Could not inspect the current test user');
      const user = await response.json();
      const userId = Number(user.id);
      const channelId = 987654;
      const idempotencyKey = 'browser-offline-chat-outbox-test';
      const clientId = 'c0d98a92-97c3-4f69-83be-44c113d61b20';
      await window.ecmsOffline.add({
        idempotencyKey, userId, channelId, clientId, method: 'POST',
        url: `/channels/${channelId}/messages`,
        body: { kind: 'discussion', body: 'browser outbox check', client_id: clientId },
        createdAt: new Date().toISOString(), status: 'pending',
      });
      await window.ecmsOffline.update(idempotencyKey, { status: 'failed', error: 'test failure' });
      const queued = await window.ecmsOffline.list(userId);
      if (queued.length !== 1 || queued[0].status !== 'failed' || queued[0].sequence !== 1) {
        throw new Error('IndexedDB did not persist and order the offline outbox item');
      }
      await window.ecmsOffline.putChatChannels(userId, [{ id: channelId, name: 'Offline test board' }]);
      await window.ecmsOffline.putChatMessages(userId, channelId, [{
        id: 21, client_id: clientId, kind: 'discussion', body: 'browser outbox check',
        created_at: new Date().toISOString(),
      }]);
      const cached = await window.ecmsOffline.getChatMessages(userId, channelId);
      if (!cached || cached.length !== 1 || cached[0].id !== 21) throw new Error('IndexedDB chat cache did not store recent messages');
      await window.ecmsOffline.clearChatCache(userId);
      if (await window.ecmsOffline.getChatChannels(userId) !== null) throw new Error('Logout cache clearing left channel data behind');
      if (!(await window.ecmsOffline.list(userId)).some((item) => item.idempotencyKey === idempotencyKey)) {
        throw new Error('Clearing chat cache unexpectedly removed the unsent outbox item');
      }
      await window.ecmsOffline.remove(idempotencyKey);
    });
    console.log('  PASS IndexedDB chat cache, ordered outbox persistence and logout cache clearing');
    const refreshStatuses = [];
    const trackRefresh = (response) => {
      if (response.url().includes('/api/auth/refresh')) refreshStatuses.push(response.status());
    };
    page.on('response', trackRefresh);
    await page.evaluate(() => sessionStorage.removeItem('ecmsToken'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#logout').waitFor({ timeout: 10000 });
    if (!refreshStatuses.includes(200)) throw new Error('Normal reload did not restore the session using its valid refresh cookie');
    page.off('response', trackRefresh);
    console.log('  PASS normal reload restores the session from a valid refresh cookie');
    const recoveryContext = await browser.newContext();
    try {
      const recoveryPage = await recoveryContext.newPage();
      await recoveryPage.goto(base, { waitUntil: 'domcontentloaded' });
      await recoveryPage.locator('#lf').waitFor();
      await recoveryPage.locator('#login-username').fill('owner');
      await recoveryPage.locator('#login-password').fill('owner123');
      await recoveryPage.locator('#lf button[type="submit"]').click();
      await recoveryPage.locator('#logout').waitFor({ timeout: 10000 });
      const recoveryLogoutRoute = '**/api/auth/logout';
      await recoveryContext.route(recoveryLogoutRoute, (route) => route.abort());
      await recoveryPage.locator('#logout').click();
      await recoveryPage.locator('#pending-logout-status').waitFor({ timeout: 10000 });
      await recoveryPage.waitForFunction(() => document.querySelector('#pending-logout-status')?.textContent.includes('confirm nahin hua'));
      await recoveryContext.unroute(recoveryLogoutRoute);
      await recoveryPage.locator('#login-username').fill('typed-recovery-user');
      await recoveryPage.locator('#login-password').fill('typed-recovery-password');
      await recoveryPage.locator('#login-password').evaluate((input) => { input.focus(); input.setSelectionRange(4, 9); });
      await recoveryPage.evaluate(() => { window.__loginFormBeforeRecovery = document.querySelector('#lf'); });
      const recoveredLogout = recoveryPage.waitForResponse((response) =>
        response.url().includes('/api/auth/logout') && response.status() === 200, { timeout: 10000 });
      await recoveryPage.evaluate(() => window.dispatchEvent(new Event('online')));
      await recoveredLogout;
      await recoveryPage.waitForFunction(() => !document.querySelector('#pending-logout-status'));
      const recoveryState = await recoveryPage.evaluate(() => ({
        username: document.querySelector('#login-username')?.value,
        password: document.querySelector('#login-password')?.value,
        focusedId: document.activeElement?.id,
        selectionStart: document.querySelector('#login-password')?.selectionStart,
        selectionEnd: document.querySelector('#login-password')?.selectionEnd,
        formPreserved: window.__loginFormBeforeRecovery === document.querySelector('#lf'),
      }));
      if (recoveryState.username !== 'typed-recovery-user' || recoveryState.password !== 'typed-recovery-password'
        || recoveryState.focusedId !== 'login-password' || recoveryState.selectionStart !== 4 || recoveryState.selectionEnd !== 9
        || !recoveryState.formPreserved || await recoveryPage.locator('#logout').count()) {
        throw new Error(`Pending logout online retry changed the active login form: ${JSON.stringify(recoveryState)}`);
      }
      console.log('  PASS pending logout online retry preserves login values, focus, selection and form node');
    } finally {
      await recoveryContext.close();
    }
    const logoutAuditUserId = await page.evaluate(async () => {
      const user = await (await fetch('/api/me', {
        headers: { Authorization: `Bearer ${sessionStorage.getItem('ecmsToken')}` },
      })).json();
      const userId = Number(user.id);
      const channelId = 987654;
      await window.ecmsOffline.add({
        idempotencyKey: 'browser-offline-chat-confirm-logout',
        userId, channelId, method: 'POST', url: `/channels/${channelId}/messages`,
        body: { kind: 'discussion', body: 'logout confirmation check' },
        createdAt: new Date().toISOString(), status: 'pending',
      });
      await window.ecmsOffline.add({
        idempotencyKey: 'browser-offline-chat-other-user',
        userId: userId + 1000000, channelId, method: 'POST', url: `/channels/${channelId}/messages`,
        body: { kind: 'discussion', body: 'other user isolation check' },
        createdAt: new Date().toISOString(), status: 'pending',
      });
      await window.ecmsOffline.putChatChannels(userId, [{ id: channelId, name: 'Logout test board' }]);
      await window.ecmsOffline.putChatMessages(userId, channelId, [{
        id: 22, kind: 'discussion', body: 'logout cache check', created_at: new Date().toISOString(),
      }]);
      return userId;
    });
    await page.locator('#logout').click();
    await page.locator('.modal-bg').waitFor();
    const logoutPrompt = await page.evaluate(() => ({
      text: document.querySelector('.modal-bg').innerText,
      focusedId: document.activeElement.id,
    }));
    if (!logoutPrompt.text.includes('1 unsent message') || logoutPrompt.focusedId !== 'logout-cancel') {
      throw new Error(`Logout confirmation did not show the unsent count with Cancel focused: ${JSON.stringify(logoutPrompt)}`);
    }
    await page.locator('#logout-cancel').click();
    if (!await page.locator('#logout').count()) throw new Error('Canceling queued logout ended the session');
    const logoutRoute = '**/api/auth/logout';
    await page.route(logoutRoute, (route) => route.abort());
    await page.locator('#logout').click();
    await page.locator('#logout-discard').waitFor();
    await page.locator('#logout-discard').click();
    await page.locator('#lf').waitFor({ timeout: 10000 });
    const failedLogoutMarker = await page.evaluate(() => window.ecmsOffline.getPendingLogout());
    if (!failedLogoutMarker || failedLogoutMarker.userId !== logoutAuditUserId) {
      throw new Error('Failed server logout did not preserve the pending marker');
    }
    if (!(await page.locator('#login-username').isEnabled()) || !(await page.locator('#login-password').isEnabled())) {
      throw new Error('Login form was disabled while server logout was pending');
    }
    if (!(await page.locator('#pending-logout-status').innerText()).includes('confirm nahin hua')) {
      throw new Error('Pending logout failure status was not shown on the login screen');
    }
    if (await page.locator('#retry-pending-logout').count()) throw new Error('Pending logout still shows a retry button');
    const blockedRefreshStatuses = [];
    const trackBlockedRefresh = (response) => {
      if (response.url().includes('/api/auth/refresh')) blockedRefreshStatuses.push(response.status());
    };
    page.on('response', trackBlockedRefresh);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#pending-logout-status').waitFor({ timeout: 10000 });
    if (blockedRefreshStatuses.length) throw new Error(`Pending logout boot attempted refresh: ${blockedRefreshStatuses.join(', ')}`);
    if (await page.locator('#logout').count()) throw new Error('Pending logout restored the authenticated session after reload');
    await page.locator('#login-username').fill('owner');
    await page.locator('#login-password').fill('owner123');
    const loginSubmitted = await page.evaluate(() => {
      const form = document.querySelector('#lf');
      if (!form) return false;
      form.requestSubmit();
      return true;
    });
    if (!loginSubmitted) throw new Error('Pending logout login form was unavailable for retry');
    await page.waitForFunction(() => document.querySelector('#pending-logout-status')?.textContent.includes('confirm nahin hua'));
    if (blockedRefreshStatuses.length || await page.locator('#logout').count()) {
      throw new Error('Failed login-submit logout retry attempted refresh or restored a session');
    }
    page.off('response', trackBlockedRefresh);
    await page.unroute(logoutRoute);
    const pendingLoginEvents = [];
    const trackPendingLogin = (response) => {
      if (response.url().includes('/api/auth/logout')) pendingLoginEvents.push(`logout:${response.status()}`);
      if (response.url().includes('/api/auth/login')) pendingLoginEvents.push(`login:${response.status()}`);
    };
    page.on('response', trackPendingLogin);
    await page.locator('#lf button[type="submit"]').click();
    await page.locator('#logout').waitFor({ timeout: 10000 });
    page.off('response', trackPendingLogin);
    const pendingLogoutSuccess = pendingLoginEvents.indexOf('logout:200');
    const pendingLoginSuccess = pendingLoginEvents.indexOf('login:200');
    if (pendingLogoutSuccess < 0 || pendingLoginSuccess < pendingLogoutSuccess) {
      throw new Error(`Pending logout retry did not complete before continuing the login submit: ${pendingLoginEvents}`);
    }
    console.log('  PASS failed logout keeps marker and blocks refresh; login submit retries logout then continues');
    let releaseStalledLogout;
    await page.route(logoutRoute, (route) => new Promise((resolve) => {
      releaseStalledLogout = () => resolve(route.abort().catch(() => {}));
    }));
    const stalledLogoutFailure = page.waitForEvent('requestfailed', {
      predicate: (request) => request.url().includes('/api/auth/logout'),
      timeout: 20000,
    });
    await page.locator('#logout').click();
    await stalledLogoutFailure;
    await page.waitForFunction(
      () => document.querySelector('#pending-logout-status')?.textContent.includes('confirm nahin hua'),
      null,
      { timeout: 20000 },
    );
    const timeoutLogoutMarker = await page.evaluate(() => window.ecmsOffline.getPendingLogout());
    if (!timeoutLogoutMarker || timeoutLogoutMarker.userId !== logoutAuditUserId) {
      throw new Error('Timed-out server logout did not preserve the pending marker');
    }
    if (await page.locator('#logout').count()) throw new Error('Timed-out logout restored the authenticated session');
    releaseStalledLogout();
    await page.unroute(logoutRoute);
    const timeoutRetryEvents = [];
    const trackTimeoutRetry = (response) => {
      if (response.url().includes('/api/auth/logout')) timeoutRetryEvents.push(`logout:${response.status()}`);
      if (response.url().includes('/api/auth/login')) timeoutRetryEvents.push(`login:${response.status()}`);
    };
    page.on('response', trackTimeoutRetry);
    await page.locator('#login-username').fill('owner');
    await page.locator('#login-password').fill('owner123');
    await page.locator('#lf button[type="submit"]').click();
    await page.locator('#logout').waitFor({ timeout: 10000 });
    page.off('response', trackTimeoutRetry);
    const timeoutLogoutSuccess = timeoutRetryEvents.indexOf('logout:200');
    const timeoutLoginSuccess = timeoutRetryEvents.indexOf('login:200');
    if (timeoutLogoutSuccess < 0 || timeoutLoginSuccess < timeoutLogoutSuccess) {
      throw new Error(`Timed-out logout did not release its retry guard: ${timeoutRetryEvents}`);
    }
    console.log('  PASS pending logout timeout preserves marker and allows a later retry');
    const offlineLogoutUserId = await page.evaluate(async () => {
      const response = await fetch('/api/me', {
        headers: { Authorization: `Bearer ${sessionStorage.getItem('ecmsToken')}` },
      });
      return Number((await response.json()).id);
    });
    await page.evaluate(async (userId) => {
      await window.ecmsOffline.add({
        idempotencyKey: 'browser-offline-chat-offline-logout',
        userId, channelId: 987655, method: 'POST', url: '/channels/987655/messages',
        body: { kind: 'discussion', body: 'offline logout discard check' },
        createdAt: new Date().toISOString(), status: 'pending',
      });
      await window.ecmsOffline.putChatChannels(userId, [{ id: 987655, name: 'Offline logout board' }]);
      await window.ecmsOffline.putChatMessages(userId, 987655, [{
        id: 23, kind: 'discussion', body: 'offline logout cache check', created_at: new Date().toISOString(),
      }]);
    }, offlineLogoutUserId);
    await context.setOffline(true);
    await page.locator('#logout').click();
    await page.locator('#logout-discard').waitFor({ timeout: 10000 });
    await page.locator('#logout-discard').click();
    await page.locator('#lf').waitFor({ timeout: 10000 });
    if (!(await page.locator('#login-username').isEnabled())
      || !(await page.locator('#pending-logout-status').innerText()).includes('Secure sign-out jari hai')) {
      throw new Error('Offline logout did not leave an enabled login form and pending status');
    }
    if (await page.locator('#retry-pending-logout').count()) throw new Error('Offline logout still shows a retry button');
    const offlineMarker = await page.evaluate(() => window.ecmsOffline.getPendingLogout());
    const offlineCleanup = await page.evaluate(async (userId) => ({
      queue: await window.ecmsOffline.list(userId),
      channels: await window.ecmsOffline.getChatChannels(userId),
      messages: await window.ecmsOffline.getChatMessages(userId, 987655),
    }), offlineLogoutUserId);
    if (!offlineMarker || offlineMarker.userId !== offlineLogoutUserId || offlineCleanup.queue.length
      || offlineCleanup.channels !== null || offlineCleanup.messages !== null) {
      throw new Error('Offline confirmed logout did not retain its marker while clearing only the confirmed user data');
    }
    const onlineAuthEvents = [];
    const trackLogoutAndRefresh = (response) => {
      if (response.url().includes('/api/auth/logout')) onlineAuthEvents.push(`logout:${response.status()}`);
      if (response.url().includes('/api/auth/refresh')) onlineAuthEvents.push(`refresh:${response.status()}`);
    };
    page.on('response', trackLogoutAndRefresh);
    await page.locator('#login-username').fill('offline-recovery-user');
    await page.locator('#login-password').fill('offline-recovery-password');
    await page.locator('#login-password').evaluate((input) => { input.focus(); input.setSelectionRange(6, 10); });
    await page.evaluate(() => { window.__loginFormBeforeOnlineRecovery = document.querySelector('#lf'); });
    await context.setOffline(false);
    await page.waitForFunction(async () => !(await window.ecmsOffline.getPendingLogout()), null, { timeout: 10000 });
    const onlineRecoveryState = await page.evaluate(() => ({
      username: document.querySelector('#login-username')?.value,
      password: document.querySelector('#login-password')?.value,
      focusedId: document.activeElement?.id,
      selectionStart: document.querySelector('#login-password')?.selectionStart,
      selectionEnd: document.querySelector('#login-password')?.selectionEnd,
      formPreserved: window.__loginFormBeforeOnlineRecovery === document.querySelector('#lf'),
    }));
    if (onlineRecoveryState.username !== 'offline-recovery-user' || onlineRecoveryState.password !== 'offline-recovery-password'
      || onlineRecoveryState.focusedId !== 'login-password' || onlineRecoveryState.selectionStart !== 6 || onlineRecoveryState.selectionEnd !== 10
      || !onlineRecoveryState.formPreserved) {
      throw new Error(`Browser online event changed the active login form: ${JSON.stringify(onlineRecoveryState)}`);
    }
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#lf').waitFor({ timeout: 10000 });
    await page.waitForFunction(async () => !(await window.ecmsOffline.getPendingLogout()), null, { timeout: 10000 });
    page.off('response', trackLogoutAndRefresh);
    const logoutSuccessIndex = onlineAuthEvents.indexOf('logout:200');
    const refreshIndex = onlineAuthEvents.findIndex((event) => event.startsWith('refresh:'));
    if (logoutSuccessIndex < 0 || onlineAuthEvents.includes('refresh:200')
      || (refreshIndex >= 0 && logoutSuccessIndex > refreshIndex)) {
      throw new Error(`Pending logout was not revoked before any refresh/session restoration: ${onlineAuthEvents}`);
    }
    if (await page.locator('#logout').count() || await page.evaluate(() => sessionStorage.getItem('ecmsToken'))) {
      throw new Error('Online boot after offline logout restored a session without password login');
    }
    console.log('  PASS offline logout survives reload and revokes before any refresh; password login remains required');
    const logoutCleanup = await page.evaluate(async (userId) => ({
      userOutbox: await window.ecmsOffline.list(userId),
      otherUserOutbox: await window.ecmsOffline.list(userId + 1000000),
      userChannels: await window.ecmsOffline.getChatChannels(userId),
      userMessages: await window.ecmsOffline.getChatMessages(userId, 987654),
    }), logoutAuditUserId);
    if (logoutCleanup.userOutbox.length || logoutCleanup.userChannels !== null
      || logoutCleanup.userMessages !== null || logoutCleanup.otherUserOutbox.length !== 1) {
      throw new Error(`Confirmed logout did not clear only the current user's offline data: ${JSON.stringify(logoutCleanup)}`);
    }
    await page.evaluate(async (userId) => window.ecmsOffline.remove('browser-offline-chat-other-user'), logoutAuditUserId);
    console.log('  PASS logout confirmation preserves data on cancel and clears only the confirmed user');

    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      if (!registration.active) throw new Error('Service worker has no active worker');
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, { timeout: 10000 });
    await context.setOffline(true);
    const coldPage = await context.newPage();
    await coldPage.goto(base, { waitUntil: 'domcontentloaded' });
    await coldPage.locator('#lf').waitFor({ timeout: 10000 });
    const offlineShell = await coldPage.evaluate(async () => {
      const keys = await caches.keys();
      const requests = [];
      for (const key of keys) {
        const cache = await caches.open(key);
        for (const request of await cache.keys()) requests.push(new URL(request.url).pathname);
      }
      return {
        controlled: Boolean(navigator.serviceWorker.controller),
        cached: requests,
      };
    });
    if (!offlineShell.controlled) throw new Error('Offline login screen was not served by the active service worker');
    if (offlineShell.cached.some((url) => url.startsWith('/api/'))) {
      throw new Error('Service worker cached an API response');
    }
    for (const iconPath of ['/icons/icon-192.png', '/icons/icon-512.png', '/icons/icon-maskable-512.png', '/icons/apple-touch-icon.png']) {
      if (!offlineShell.cached.includes(iconPath)) throw new Error(`Cold offline shell cache is missing ${iconPath}`);
    }
    await context.setOffline(false);
    await coldPage.close();
    console.log('  PASS active service worker serves cold offline login shell and never caches API responses');
    await context.close();
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
    await fs.promises.rm(privateDocumentDir, { recursive: true, force: true });
    await fs.promises.rm(process.env.PRIVATE_MEDIA_DIR, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
