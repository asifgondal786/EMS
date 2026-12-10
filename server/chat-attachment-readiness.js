'use strict';

const TABLE_NAMES = ['chat_attachments', 'chat_attachment_quotas'];

function isMissingAttachmentTable(error) {
  const message = String(error && error.message || '').toLowerCase();
  return error && error.code === '42P01'
    || TABLE_NAMES.some((table) => message.includes(`no such table: ${table}`)
      || message.includes(`relation "${table}" does not exist`)
      || message.includes(`relation ${table} does not exist`));
}

function notReadyError() {
  return Object.assign(new Error('Chat attachments are not ready yet.'), {
    status: 503,
    code: 'CHAT_ATTACHMENTS_NOT_READY',
  });
}

async function tablesReady(db) {
  try {
    await db.prepare('SELECT id FROM chat_attachments LIMIT 0').all();
    await db.prepare('SELECT user_id FROM chat_attachment_quotas LIMIT 0').all();
    return true;
  } catch (error) {
    if (isMissingAttachmentTable(error)) return false;
    throw error;
  }
}

module.exports = { isMissingAttachmentTable, notReadyError, tablesReady };
