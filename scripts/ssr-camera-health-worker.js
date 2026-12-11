'use strict';

require('../server/config');

if (process.env.SSR_CAMERA_HEALTH_WORKER_ENABLED !== '1') {
  console.log('SSR camera health worker disabled; set SSR_CAMERA_HEALTH_WORKER_ENABLED=1 to enable.');
} else {
  const { startWorker } = require('../server/ssr-camera-health-worker');
  const worker = startWorker();
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    worker.stop().catch(() => {
      console.error('SSR camera health worker could not stop cleanly.');
      process.exitCode = 1;
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
