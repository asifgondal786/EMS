'use strict';

function getAdapter() {
  if (process.env.NODE_ENV === 'production' || process.env.VERCEL
    || process.env.ECMS_NOTIFICATION_ADAPTER !== 'mock') return null;
  return require('./notification-adapters/mock');
}

async function status() {
  const adapter = getAdapter();
  return adapter ? adapter.status() : { available: false, adapter: 'off' };
}

module.exports = { getAdapter, status };
