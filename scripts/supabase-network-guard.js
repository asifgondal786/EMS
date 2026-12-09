'use strict';

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');

const marker = process.env.ECMS_SUPABASE_GUARD_FILE;

function attempted(target) {
  let url;
  try {
    if (typeof target === 'string' || target instanceof URL) url = new URL(target);
    else if (target && target.url) url = new URL(target.url);
    else if (target && (target.hostname || target.host)) {
      const protocol = target.protocol || (target.port === 443 ? 'https:' : 'http:');
      url = new URL(`${protocol}//${target.hostname || target.host}${target.port ? `:${target.port}` : ''}`);
    }
  } catch { return false; }
  if (!url || url.hostname !== 'guard.invalid') return false;
  if (marker) fs.appendFileSync(marker, `${url.protocol}//${url.hostname}${url.pathname}\n`);
  return true;
}

const originalFetch = globalThis.fetch;
globalThis.fetch = function guardedFetch(input, ...args) {
  if (attempted(input)) return Promise.reject(new Error('Blocked test request to guard.invalid'));
  return originalFetch.call(this, input, ...args);
};

for (const client of [http, https]) {
  for (const method of ['request', 'get']) {
    const original = client[method];
    client[method] = function guardedRequest(input, ...args) {
      if (attempted(input)) throw new Error('Blocked test request to guard.invalid');
      return original.call(this, input, ...args);
    };
  }
}
