require('./config').assertConfig();
const express = require('express');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const http = require('http');
const path = require('path');
const { db } = require('./db');
const realtime = require('./realtime');

const app = express();
const configuredTrustProxy = process.env.TRUST_PROXY;
if (configuredTrustProxy && configuredTrustProxy.trim()) {
  const value = configuredTrustProxy.trim().toLowerCase();
  if (value === 'off') {
    app.set('trust proxy', false);
  } else {
    const hops = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(hops)) {
      throw new Error('TRUST_PROXY must be "off" or a non-negative integer hop count.');
    }
    // Behind one Caddy or nginx proxy, set TRUST_PROXY=1.
    app.set('trust proxy', hops);
  }
}
app.disable('x-powered-by');
app.use(helmet({
  strictTransportSecurity: false,
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:', 'https:', 'http:'],
      connectSrc: ["'self'", 'ws:', 'wss:'],
      mediaSrc: ["'self'", 'https:', 'http:', 'blob:'],
      upgradeInsecureRequests: null,
    },
  },
}));
app.use((req, res, next) => {
  const forwardedProto = String(req.get('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase();
  // Vercel terminates external TLS before invoking the Express function.
  if (process.env.VERCEL || req.secure || forwardedProto === 'https') {
    res.set('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }
  next();
});
// Photo proof gets a route-specific parser limit before the standard small JSON limit.
app.use('/api', require('./routes/chat-attachments'));
app.use('/api/tasks/:id/proof', express.json({ limit: '3mb' }), require('./routes/task-proof'));
app.use('/api/channels/:id/voice-notes', express.json({ limit: '3mb' }), require('./routes/voice-notes'));
app.use('/api/field-files', express.json({ limit: '4.2mb' }));
app.use('/api/clerical/documents/:id/pdf', express.json({ limit: '4.2mb' }));
app.use(express.json({ limit: '256kb' }));
app.use('/api/auth/login', rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  handler: (_req, res) => res.status(429).json({ error: 'Too many failed login attempts. Try again in 15 minutes.' }),
}));

app.use('/api', require('./routes/custom-v2'));
app.use('/api', require('./routes/org'));
app.use('/api', require('./routes/employee-expiry'));
app.use('/api', require('./routes/custom'));
app.use('/api', require('./routes/tasks'));
app.use('/api', require('./routes/attendance'));
app.use('/api', require('./routes/biometric'));
app.use('/api', require('./routes/notifications'));
app.use('/api', require('./routes/workforce'));
app.use('/api', require('./routes/security'));
app.use('/api', require('./routes/security-ops'));
app.use('/api', require('./routes/patrol'));
app.use('/api', require('./routes/technical'));
app.use('/api', require('./routes/ssr'));
app.use('/api', require('./routes/supply'));
app.use('/api', require('./routes/vehicular'));
app.use('/api', require('./routes/clerical'));
app.use('/api', require('./routes/accounts'));
app.use('/api', require('./routes/chat'));
app.use('/api', require('./routes/reports'));
app.get('/api/health', async (req, res, next) => {
  try {
    if (db.health) await db.health();
    else await db.prepare('SELECT 1').get();
    res.json({ ok: true, time: new Date().toISOString() });
  } catch (error) { next(error); }
});
app.use('/api', (req, res) => res.status(404).json({ error: 'Unknown endpoint' }));

app.use(express.static(path.join(__dirname, '..', 'public')));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request body is too large' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Request body must be valid JSON' });
  if (err.code === 'CHAT_ATTACHMENTS_NOT_READY') {
    return res.status(503).json({ error: 'Chat attachments are not ready yet.' });
  }
  const status = Number(err.status || err.statusCode);
  if (status >= 400 && status < 500) {
    return res.status(status).json({
      error: err.message || 'Request failed',
      ...(err.code ? { code: err.code } : {}),
    });
  }
  console.error('Unhandled server error', { name: err.name || 'Error', path: req.path });
  return res.status(500).json({ error: 'Server error' });
});

async function start(port = process.env.PORT || 3000) {
  // Demo data is local-only unless an isolated environment explicitly opts in.
  if (!(await db.prepare('SELECT 1 FROM users LIMIT 1').get())) {
    const production = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
    const allowDemoSeed = process.env.ALLOW_DEMO_SEED === '1';
    if (db.dialect === 'postgres') {
      if (production && !allowDemoSeed) console.log('demo seed skipped in production');
      throw new Error('Supabase database is empty. Provision the first owner with `npm run provision:owner` before starting EMS.');
    }
    if (production && !allowDemoSeed) {
      console.log('demo seed skipped in production');
    } else {
      console.log('Empty database detected, seeding demo data...');
      await require('./seed').run();
    }
  }
  const server = http.createServer(app);
  realtime.init(server);
  return new Promise((resolve) => server.listen(port, () => {
    console.log(`ECMS running on http://localhost:${server.address().port}`);
    resolve(server);
  }));
}

function installStandaloneShutdown(server) {
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceExit = setTimeout(() => process.exit(1), 10_000);
    console.log(`Received ${signal}; shutting down.`);
    let failed = false;
    const reportFailure = (stage, error) => {
      failed = true;
      console.error(`Shutdown ${stage} failed`, { name: error && error.name ? error.name : 'Error' });
    };
    try { await realtime.close(server); } catch (error) { reportFailure('network', error); }
    try { require('./routes/custom-v2/shared').stopRuleScheduler(); } catch (error) { reportFailure('rules timer', error); }
    try { require('./employee-expiry').stopEmployeeExpiryScheduler(); } catch (error) { reportFailure('expiry timer', error); }
    try { await db.close(); } catch (error) { reportFailure('database', error); }
    clearTimeout(forceExit);
    process.exit(failed ? 1 : 0);
  };
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  return shutdown;
}

if (require.main === module) start().then(installStandaloneShutdown);
module.exports = { app, start, installStandaloneShutdown };
