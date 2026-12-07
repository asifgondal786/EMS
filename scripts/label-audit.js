'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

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
  const { chromium } = require('playwright');
  const { start } = require('../server');
  const server = await start(0);
  let browser;
  try {
    browser = await chromium.launch({ executablePath, headless: true });
    const context = await browser.newContext({
      viewport: captureScreenshots ? { width: 390, height: 844 } : { width: 1360, height: 800 },
      isMobile: captureScreenshots,
      deviceScaleFactor: captureScreenshots ? 2 : 1,
    });
    const page = await context.newPage();
    const base = `http://127.0.0.1:${server.address().port}`;
    await page.goto(base);
    await auditPage(page, 'login');
    await page.locator('#login-username').fill('owner');
    await page.locator('#login-password').fill('owner123');
    await page.locator('#lf button[type="submit"]').click();
    await page.locator('#side').waitFor();

    const departmentSelect = page.locator('#deptsel');
    if (await departmentSelect.count()) await departmentSelect.selectOption({ label: 'Technical' });
    await openNavigation(page, '#/admin');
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
