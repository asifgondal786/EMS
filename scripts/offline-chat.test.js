'use strict';

const assert = require('node:assert/strict');
const { orderOfflineMutations, reconcileChatMessages } = require('../public/offline-store');

function run() {
  const ordered = orderOfflineMutations([
    { idempotencyKey: 'third', sequence: 3, createdAt: '2026-01-01T00:00:00.000Z' },
    { idempotencyKey: 'first', sequence: 1, createdAt: '2026-01-03T00:00:00.000Z' },
    { idempotencyKey: 'second', sequence: 2, createdAt: '2026-01-02T00:00:00.000Z' },
  ]);
  assert.deepEqual(ordered.map((item) => item.idempotencyKey), ['first', 'second', 'third']);

  const clientId = 'c0d98a92-97c3-4f69-83be-44c113d61b08';
  const merged = reconcileChatMessages([
    { id: `pending-${clientId}`, client_id: clientId, body: 'queued text', created_at: '2026-01-01T00:00:00.000Z' },
  ], [
    { id: 41, client_id: clientId, body: 'queued text', created_at: '2026-01-01T00:00:01.000Z' },
    { id: 41, client_id: clientId, body: 'queued text', created_at: '2026-01-01T00:00:01.000Z' },
  ]);
  assert.equal(merged.length, 1, 'replay and backfill should reconcile one server message');
  assert.equal(merged[0].id, 41);
  assert.equal(merged[0].body, 'queued text');
  assert.equal(merged[0].pending, false);
  assert.equal(merged[0].sync_status, 'sent');
  const serverFirst = reconcileChatMessages([
    { id: 41, client_id: clientId, body: 'queued text', created_at: '2026-01-01T00:00:01.000Z' },
  ], [
    { id: `pending-${clientId}`, client_id: clientId, body: 'queued text', pending: true, sync_status: 'pending', queue_key: 'retry-me' },
  ]);
  assert.equal(serverFirst.length, 1);
  assert.equal(serverFirst[0].id, 41);
  assert.equal(serverFirst[0].pending, true);
  assert.equal(serverFirst[0].queue_key, 'retry-me');
  const pendingOrder = reconcileChatMessages([], [
    { id: 'pending-later', queue_sequence: 2, created_at: '2020-01-01T00:00:00.000Z' },
    { id: 'pending-earlier', queue_sequence: 1, created_at: '2030-01-01T00:00:00.000Z' },
  ]);
  assert.deepEqual(pendingOrder.map((message) => message.id), ['pending-earlier', 'pending-later']);
}

module.exports = { run };
