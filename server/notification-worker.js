'use strict';

const { db } = require('./db');
const { getAdapter } = require('./notification-adapter');
const { processDue } = require('./notifications');

async function main() {
  if (!getAdapter()) throw new Error('Notification worker requires the local/test-only mock adapter');
  const results = await processDue();
  const summary = results.reduce((counts, row) => {
    counts[row.status] = (counts[row.status] || 0) + 1;
    return counts;
  }, {});
  console.log('Notification mock worker completed one batch', summary);
}

if (require.main === module) {
  main().catch((error) => {
    console.error('Notification worker failed', { code: error.code || error.name || 'Error' });
    process.exitCode = 1;
  }).finally(() => db.close());
}

module.exports = { main };
