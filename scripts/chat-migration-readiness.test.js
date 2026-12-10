'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');

async function run({ base, api, db, tokens, boardId, taskId, proofId }) {
  for (const [username, password] of [['owner', 'owner123'], ['tech.head', 'ecms123']]) {
    const login = await api('POST', '/api/auth/login', { username, password });
    assert.equal(login.status, 200, `refresh long-running smoke-test token for ${username}: ${login.data.error || ''}`);
    tokens[username] = login.data.token;
  }

  await db.prepare('DROP TABLE chat_attachments').run();
  await db.prepare('DROP TABLE chat_attachment_quotas').run();

  const channelList = await api('GET', '/api/channels', null, 'owner');
  assert.equal(channelList.status, 200);
  const messages = await api('GET', `/api/channels/${boardId}/messages`, null, 'owner');
  assert.equal(messages.status, 200);
  assert(messages.data.every((message) => Array.isArray(message.attachments) && message.attachments.length === 0),
    'legacy chat hydration remains usable without the attachment table');

  const clientId = crypto.randomUUID();
  const body = { kind: 'discussion', body: 'Message while attachment migration is pending', client_id: clientId };
  const sent = await api('POST', `/api/channels/${boardId}/messages`, body, 'owner');
  assert.equal(sent.status, 201, sent.data.error);
  assert.deepEqual(sent.data.attachments, []);
  const persistedMessage = await db.prepare('SELECT id,channel_id,user_id,client_id,body FROM messages WHERE client_id=?')
    .get(clientId);
  assert(persistedMessage, 'chat message is committed while attachment tables are absent');
  assert.equal(persistedMessage.id, sent.data.id);
  const replay = await api('POST', `/api/channels/${boardId}/messages`, body, 'owner');
  assert.equal(replay.status, 200);
  assert.equal(replay.data.id, sent.data.id);
  assert.deepEqual(replay.data.attachments, []);

  const queuedClientId = crypto.randomUUID();
  const queuedKey = `offline-chat-${crypto.randomUUID()}`;
  const queuedBody = {
    kind: 'discussion',
    body: 'Offline queue replay while attachment migration is pending',
    client_id: queuedClientId,
    client_created_at: new Date().toISOString(),
  };
  const queuedSend = await api('POST', `/api/channels/${boardId}/messages`, queuedBody, 'owner', {
    'Idempotency-Key': queuedKey,
  });
  assert.equal(queuedSend.status, 201, queuedSend.data.error);
  const queuedPersisted = await db.prepare('SELECT id FROM messages WHERE client_id=?').get(queuedClientId);
  assert(queuedPersisted, 'idempotent offline replay commits without attachment tables');
  const queuedReplay = await api('POST', `/api/channels/${boardId}/messages`, queuedBody, 'owner', {
    'Idempotency-Key': queuedKey,
  });
  assert.equal(queuedReplay.status, 201, queuedReplay.data.error);
  assert.equal(queuedReplay.data.id, queuedPersisted.id, 'idempotency replay returns the committed message');

  const attachmentId = crypto.randomUUID();
  const attachmentClientId = crypto.randomUUID();
  const linked = await api('POST', `/api/channels/${boardId}/messages`, {
    kind: 'discussion',
    body: 'Attachment message must not be committed without its migration',
    client_id: attachmentClientId,
    attachment_ids: [attachmentId],
  }, 'owner');
  assert.equal(linked.status, 503);
  assert.match(linked.data.error, /not ready/i);
  assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM messages WHERE client_id=?').get(attachmentClientId))
    .count, 0, 'failed attachment linking does not commit a message');

  const capability = await api('GET', '/api/chat/attachments/capability', null, 'owner');
  assert.equal(capability.status, 200);
  assert.equal(capability.data.attachmentsEnabled, false);
  assert.equal(capability.data.reason, 'not_ready');

  const form = new FormData();
  form.append('file', new Blob([Buffer.from('upload not allowed')], { type: 'image/png' }), 'not-ready.png');
  const uploadResponse = await fetch(`${base}/api/channels/${boardId}/attachments`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${tokens.owner}` },
    body: form,
  });
  assert.equal(uploadResponse.status, 503);
  assert.match((await uploadResponse.json()).error, /not ready/i);
  assert.equal((await api('GET', `/api/attachments/${attachmentId}`, null, 'owner')).status, 503);
  assert.equal((await api('DELETE', `/api/attachments/${attachmentId}`, null, 'owner')).status, 503);

  const voice = await api('POST', `/api/channels/${boardId}/voice-notes`, {
    mime: 'audio/webm',
    dataUrl: 'data:audio/webm;base64,GkXfo5Q=',
    client_id: crypto.randomUUID(),
  }, 'owner');
  assert.equal(voice.status, 201, voice.data.error);
  const voiceId = voice.data.body.slice('voice-note:'.length);
  const voiceDownload = await fetch(`${base}/api/channels/${boardId}/voice-notes/${voiceId}`, {
    headers: { Authorization: `Bearer ${tokens.owner}` },
  });
  assert.equal(voiceDownload.status, 200);
  assert.equal((await api('GET', `/api/tasks/${taskId}/proof/${proofId}`, null, 'owner')).status, 200);
  assert.equal((await api('GET', '/api/live', null, 'tech.head')).status, 200);
  assert.equal((await api('POST', '/api/auth/logout', null)).status, 200);

  console.log('  PASS chat, message replay, voice, task proof, dashboard and logout without attachment tables; attachment routes return 503');
}

module.exports = { run };
