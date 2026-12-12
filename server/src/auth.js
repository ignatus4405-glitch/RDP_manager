'use strict';
/**
 * Лёгкая JWT-совместимая авторизация на HMAC-SHA256 (без внешних зависимостей).
 */
const crypto = require('crypto');
const { db, getTokenSecret } = require('./db');

function tokenTtl(value = process.env.RDP_MANAGER_TOKEN_TTL) {
  if (value === undefined || value === '') return 3600;
  if (!/^\d+$/.test(String(value)) || Number(value) < 900 || !Number.isSafeInteger(Number(value))) throw new Error('RDP_MANAGER_TOKEN_TTL должен быть целым числом не менее 900 секунд.');
  if (Number(value) > 3600) { console.warn('RDP_MANAGER_TOKEN_TTL ограничен 3600 секундами; заданное большее значение уменьшено.'); return 3600; }
  return Number(value);
}
const TOKEN_TTL_SECONDS = tokenTtl();

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function signToken(payload) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const iat = Math.floor(Date.now() / 1000);
  const body = b64url(JSON.stringify({ ...payload, iat, exp: iat + TOKEN_TTL_SECONDS }));
  const signature = crypto.createHmac('sha256', getTokenSecret()).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${signature}`;
}

function verifyToken(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const [header, body, signature] = parts;
  const expected = crypto.createHmac('sha256', getTokenSecret()).update(`${header}.${body}`).digest('base64url');
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(payload.iat) || !Number.isSafeInteger(payload.exp) || payload.iat > now || payload.exp <= now || payload.exp <= payload.iat || payload.exp - payload.iat > 3600) return null;
    return payload;
  } catch {
    return null;
  }
}

// Resolve identity and privileges from the database for every new request.
function authenticateToken(token) {
  const payload = verifyToken(token);
  if (!payload || !Number.isSafeInteger(payload.sub) || !Number.isSafeInteger(payload.ver)) return null;
  const user = db.prepare('SELECT id, username, role, disabled, must_change_password, token_version FROM users WHERE id = ?').get(payload.sub);
  if (!user || user.disabled || user.token_version !== payload.ver) return null;
  // Legacy access tokens have no sid; a present sid must always be valid.
  const sessionId = payload.sid === undefined ? null : payload.sid;
  if (payload.sid !== undefined && !require('./auth-session-runtime').sessions.valid(user.id, user.token_version, sessionId)) return null;
  return { id: user.id, username: user.username, role: user.role, tokenVersion: user.token_version, sessionId, must_change_password: !!user.must_change_password };
}

/** Middleware: требует действующую учётную запись и актуальный токен */
function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  const user = authenticateToken(token);
  if (!user) return res.status(401).json({ error: 'Требуется авторизация' });
  req.user = user;
  const allowed = (req.method === 'GET' && req.path === '/me') || (req.method === 'POST' && ['/change-password', '/auth/logout', '/auth/logout-all'].includes(req.path));
  if (user.must_change_password && !allowed) return res.status(403).json({ error: 'Перед продолжением необходимо сменить пароль.', code: 'PASSWORD_CHANGE_REQUIRED' });
  next();
}

/** Middleware: только для администраторов */
function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'Доступно только администраторам' });
  }
  next();
}

module.exports = { signToken, verifyToken, authenticateToken, requireAuth, requireAdmin, TOKEN_TTL_SECONDS, tokenTtl };
