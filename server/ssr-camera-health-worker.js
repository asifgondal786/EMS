'use strict';

const { db } = require('./db');
const { runCameraHealthCheck } = require('./ssr-camera-health');

function isWorkerEnabled(env = process.env) {
  return env.SSR_CAMERA_HEALTH_WORKER_ENABLED === '1';
}

function intervalFromEnv(env = process.env) {
  const interval = Number(env.SSR_CAMERA_HEALTH_WORKER_INTERVAL_MS || 300000);
  if (!Number.isInteger(interval) || interval < 1000 || interval > 86400000) {
    throw new Error('SSR_CAMERA_HEALTH_WORKER_INTERVAL_MS must be between 1000 and 86400000.');
  }
  return interval;
}

function tickOnce(options) {
  return runCameraHealthCheck(options);
}

function startWorker({ env = process.env, tick = runCameraHealthCheck, logger = console, closeDb = () => db.close() } = {}) {
  if (!isWorkerEnabled(env)) return null;
  const interval = intervalFromEnv(env);
  let stopped = false;
  let timer = null;
  let inFlight = Promise.resolve();
  let stopPromise = null;

  async function runTick() {
    try {
      const result = await tick({ actorId: null });
      logger.log(`SSR camera health tick complete: checked=${result.checked}, online=${result.online}, offline=${result.offline}.`);
    } catch {
      logger.error('SSR camera health tick failed; check worker configuration and database availability.');
    }
    if (!stopped) timer = setTimeout(() => { inFlight = runTick(); }, interval);
  }

  inFlight = runTick();
  return {
    stop() {
      if (stopPromise) return stopPromise;
      stopped = true;
      if (timer) clearTimeout(timer);
      stopPromise = inFlight.then(() => closeDb());
      return stopPromise;
    },
  };
}

module.exports = { intervalFromEnv, isWorkerEnabled, startWorker, tickOnce };
