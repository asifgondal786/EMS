const { assertConfig } = require('./config');
assertConfig();

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { db, now } = require('./db');

const SECRET = process.env.JWT_SECRET || 'change-me-in-production';
const REFRESH_COOKIE = 'ecms_refresh';
const SESSION_DAYS = 7;
const DEFAULT_SESSION_MS = SESSION_DAYS * 86400000;
const MANAGER_ROLES = ['owner', 'head', 'supervisor'];
const ALL_DEPT_ROLES = ['owner', 'auditor', 'itadmin'];
const OFFLINE_PIN_ROLES = ['head', 'supervisor', 'staff', 'field'];

const hashToken = (value) => crypto.createHash('sha256').update(value).digest('hex');
const sign = (u, sessionId) => jwt.sign({ id: u.id, sid: sessionId }, SECRET, { expiresIn: '15m' });

async function newSession(user, { maxAgeMs = DEFAULT_SESSION_MS } = {}) {
  const id = crypto.randomUUID();
  const refreshSecret = crypto.randomBytes(48).toString('base64url');
  const expiresAt = new Date(Date.now() + maxAgeMs).toISOString();
  const device = OFFLINE_PIN_ROLES.includes(user.role)
    ? await db.prepare('SELECT id FROM offline_login_devices WHERE user_id=? AND revoked_at IS NULL').get(user.id)
    : null;
  await db.prepare(`INSERT INTO auth_sessions
    (id,user_id,refresh_hash,created_at,expires_at,device_id) VALUES (?,?,?,?,?,?)`)
    .run(id, user.id, hashToken(refreshSecret), now(), expiresAt, device?.id || null);
  return { token: sign(user, id), refreshToken: `${id}.${refreshSecret}`, maxAgeMs };
}

function parseRefreshToken(token) {
  const value = String(token || '');
  const dot = value.indexOf('.');
  if (dot < 1 || dot === value.length - 1) return null;
  return { id: value.slice(0, dot), secret: value.slice(dot + 1) };
}

function sameHash(a, b) {
  const left = Buffer.from(String(a || ''), 'hex');
  const right = Buffer.from(String(b || ''), 'hex');
  return left.length === right.length && left.length === 32 && crypto.timingSafeEqual(left, right);
}

async function rotateRefreshToken(token) {
  const parsed = parseRefreshToken(token);
  if (!parsed) return null;
  const session = await db.prepare(`SELECT * FROM auth_sessions WHERE id=? AND revoked_at IS NULL AND expires_at>?`).get(parsed.id, now());
  if (!session || !sameHash(session.refresh_hash, hashToken(parsed.secret))) return null;
  if (session.device_id
    && !await db.prepare('SELECT 1 FROM offline_login_devices WHERE id=? AND revoked_at IS NULL').get(session.device_id)) return null;

  const user = await db.prepare('SELECT id, username, full_name, role, department_id, trade_id, must_change_password FROM users WHERE id=? AND active=1').get(session.user_id);
  if (!user) return null;
  const refreshSecret = crypto.randomBytes(48).toString('base64url');
  const nextHash = hashToken(refreshSecret);
  const changed = await db.prepare(`UPDATE auth_sessions SET refresh_hash=?,last_used_at=?
    WHERE id=? AND refresh_hash=? AND revoked_at IS NULL`).run(nextHash, now(), session.id, session.refresh_hash);
  if (changed.changes !== 1) return null;
  if (session.device_id) {
    await db.prepare('UPDATE offline_login_devices SET last_seen_at=? WHERE id=? AND revoked_at IS NULL')
      .run(now(), session.device_id);
  }
  return { token: sign(user, session.id), refreshToken: `${session.id}.${refreshSecret}`, user, maxAgeMs: Math.max(0, Date.parse(session.expires_at) - Date.now()) };
}

async function revokeRefreshToken(token) {
  const parsed = parseRefreshToken(token);
  if (!parsed) return;
  const session = await db.prepare('SELECT id FROM auth_sessions WHERE id=? AND revoked_at IS NULL').get(parsed.id);
  if (session) {
    await db.prepare('UPDATE auth_sessions SET revoked_at=? WHERE id=? AND revoked_at IS NULL').run(now(), parsed.id);
  }
}

async function revokeUserSessions(userId) {
  await db.prepare('UPDATE auth_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').run(now(), userId);
}

function readRefreshCookie(req) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const item = part.trim();
    const equal = item.indexOf('=');
    if (equal < 0 || item.slice(0, equal) !== REFRESH_COOKIE) continue;
    try { return decodeURIComponent(item.slice(equal + 1)); } catch { return null; }
  }
  return null;
}

function setRefreshCookie(res, token, lifetimeMs = DEFAULT_SESSION_MS) {
  const maxAge = Math.max(0, Math.floor(lifetimeMs / 1000));
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${REFRESH_COOKIE}=${encodeURIComponent(token)}; Path=/api/auth; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure}`);
}

function clearRefreshCookie(res) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${REFRESH_COOKIE}=; Path=/api/auth; Max-Age=0; HttpOnly; SameSite=Strict${secure}`);
}

async function userFromToken(token) {
  try {
    const { id, sid } = jwt.verify(token, SECRET);
    if (!sid) return null;
    const user = await db.prepare('SELECT id, username, full_name, role, department_id, trade_id, must_change_password FROM users WHERE id=? AND active=1').get(id);
    if (!user) return null;
    const session = await db.prepare(`SELECT 1 FROM auth_sessions s
      LEFT JOIN offline_login_devices d ON d.id=s.device_id
      WHERE s.id=? AND s.user_id=? AND s.revoked_at IS NULL AND s.expires_at>?
        AND (s.device_id IS NULL OR (d.id IS NOT NULL AND d.revoked_at IS NULL))`).get(sid, id, now());
    return session ? { ...user, session_id: sid } : null;
  } catch { return null; }
}

async function auth(req, res, next) {
  const h = req.headers.authorization || '';
  try {
    const user = await userFromToken(h.startsWith('Bearer ') ? h.slice(7) : '');
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    const route = String(req.originalUrl || '').split('?')[0];
    if (user.must_change_password && !route.endsWith('/auth/change-password') && !route.endsWith('/me')) {
      return res.status(403).json({ error: 'Change your temporary password before continuing', code: 'PASSWORD_CHANGE_REQUIRED' });
    }
    req.user = user;
    next();
  } catch (error) {
    next(error);
  }
}

const isManager = (u) => MANAGER_ROLES.includes(u.role);
const seesAllDepts = (u) => ALL_DEPT_ROLES.includes(u.role);
const canAccessDept = (u, deptId) => seesAllDepts(u) || u.department_id === Number(deptId);
const canManageDept = (u, deptId) => u.role === 'owner' || (['head', 'supervisor'].includes(u.role) && u.department_id === Number(deptId));
const canConfigureDept = (u, deptId) => u.role === 'owner' || u.role === 'itadmin' || (u.role === 'head' && u.department_id === Number(deptId));

const requireRole = (...roles) => (req, res, next) =>
  roles.includes(req.user.role) ? next() : res.status(403).json({ error: 'Not allowed for your role' });

module.exports = {
  sign, auth, userFromToken, isManager, seesAllDepts, canAccessDept, canManageDept, canConfigureDept, requireRole,
  newSession, rotateRefreshToken, revokeRefreshToken, revokeUserSessions, readRefreshCookie, setRefreshCookie, clearRefreshCookie,
  OFFLINE_PIN_ROLES,
};
