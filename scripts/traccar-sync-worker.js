'use strict';

require('../server/config');

if (process.env.TRACCAR_SYNC_WORKER_ENABLED !== '1') {
  console.log('Traccar sync worker disabled; set TRACCAR_SYNC_WORKER_ENABLED=1 to enable.');
} else {
  const { startWorker } = require('../server/traccar-sync-worker');
  const worker = startWorker();
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    worker.stop().catch(() => {
      console.error('Traccar sync worker could not stop cleanly.');
      process.exitCode = 1;
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
