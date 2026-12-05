const { db, now } = require('./db');

const KEY_RE = /^[A-Za-z0-9._:-]{16,128}$/;

function idempotent(handler) {
  return async (req, res, next) => {
    const key = req.get('Idempotency-Key');
    if (!key) return handler(req, res, next);
    if (!KEY_RE.test(key)) return res.status(400).json({ error: 'Invalid idempotency key' });

    try {
      const response = await db.transaction(async () => {
        const inserted = await db.prepare('INSERT INTO mutation_receipts (id,user_id,response,created_at) VALUES (?,?,NULL,?) ON CONFLICT (id,user_id) DO NOTHING')
          .run(key, req.user.id, now());
        if (!inserted.changes) {
          const receipt = await db.prepare('SELECT response FROM mutation_receipts WHERE id=? AND user_id=?').get(key, req.user.id);
          if (!receipt || !receipt.response) throw Object.assign(new Error('This update is already being processed. Retry shortly.'), { status: 409 });
          return JSON.parse(receipt.response);
        }
        const captured = {
          statusCode: 200, body: undefined, sent: false,
          status(code) { this.statusCode = Number(code); return this; },
          json(body) { this.body = body; this.sent = true; return this; },
        };
        await handler(req, captured, next);
        if (!captured.sent) throw new Error('Idempotent route did not return a response.');
        const result = { status: captured.statusCode, body: captured.body };
        await db.prepare('UPDATE mutation_receipts SET response=? WHERE id=? AND user_id=?')
          .run(JSON.stringify(result), key, req.user.id);
        return result;
      })();
      return res.status(response.status).json(response.body);
    } catch (error) { return next(error); }
  };
}

module.exports = { idempotent };
