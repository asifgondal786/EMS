'use strict';

const crypto = require('node:crypto');

const deliveries = [];
const processed = new Map();
const channels = new Set(['sms', 'whatsapp']);

async function send(message) {
  if (!message || !channels.has(message.channel)
    || typeof message.destination !== 'string'
    || typeof message.text !== 'string' || !message.text.trim() || message.text.length > 500) {
    throw Object.assign(new Error('Mock notice payload is invalid'), { code: 'invalid_mock_payload', retryable: false });
  }
  if (typeof message.idempotency_key !== 'string' || !message.idempotency_key) {
    throw Object.assign(new Error('Mock notice idempotency key is required'), { code: 'invalid_idempotency_key', retryable: false });
  }
  const existing = processed.get(message.idempotency_key);
  if (existing) return existing;
  const reference = `mock-${crypto.randomUUID()}`;
  const result = { accepted: true, reference };
  processed.set(message.idempotency_key, result);
  deliveries.push({ reference, channel: message.channel, idempotency_key: message.idempotency_key, sent_at: new Date().toISOString() });
  if (deliveries.length > 100) {
    const expired = deliveries.shift();
    processed.delete(expired.idempotency_key);
  }
  return result;
}

async function status() {
  return { available: true, adapter: 'mock', accepted_count: deliveries.length };
}

module.exports = { name: 'mock', send, status };
