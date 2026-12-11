'use strict';

const { db } = require('./db');
const { syncTraccarVehicles } = require('./vehicular-service');

function isWorkerEnabled(env = process.env) {
  return env.TRACCAR_SYNC_WORKER_ENABLED === '1';
}

function intervalFromEnv(env = process.env) {
  const interval = Number(env.TRACCAR_SYNC_WORKER_INTERVAL_MS || 300000);
  if (!Number.isInteger(interval) || interval < 1000 || interval > 86400000) {
    throw new Error('TRACCAR_SYNC_WORKER_INTERVAL_MS must be between 1000 and 86400000.');
  }
  return interval;
}

function tickOnce(options) {
  return syncTraccarVehicles(options);
}

function startWorker({ env = process.env, tick = syncTraccarVehicles, logger = console, closeDb = () => db.close() } = {}) {
  if (!isWorkerEnabled(env)) return null;
  const interval = intervalFromEnv(env);
  let stopped = false;
  let timer = null;
  let inFlight = Promise.resolve();
  let stopPromise = null;

  async function runTick() {
    try {
      const result = await tick({ actorId: null });
      logger.log(`Traccar sync tick complete: synced=${result.synced}.`);
    } catch {
      logger.error('Traccar sync tick failed; check worker configuration and database availability.');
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
