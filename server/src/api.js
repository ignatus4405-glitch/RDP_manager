'use strict';
/**
 * REST API RDP Manager.
 * Все маршруты монтируются под /api. Чтение доступно всем авторизованным,
 * изменение — только администраторам.
 */
const express = require('express');
const { db, DATA_DIR } = require('./db');
const { passwords, DUMMY } = require('./password-hasher');
const { passwordPolicyError } = require('./password-policy');
const authEvents = require('./auth-events');
const { loginAlerts } = require('./login-alerts');
const { createLoginJournal } = require('./login-journal');
const loginJournal = createLoginJournal(db);
let journalWriteFailed = false;
try { loginJournal.cleanup(); } catch { console.error('[auth] Не удалось очистить журнал попыток входа.'); }
const journalCleanupTimer = setInterval(() => { try { loginJournal.cleanup(); } catch { console.error('[auth] Не удалось очистить журнал попыток входа.'); } }, 60 * 60 * 1000);
journalCleanupTimer.unref();
function recordLoginAttempt(kind, username, ip) {
  if (kind !== 'success') loginAlerts.record(kind, { username, ip });
  try { loginJournal.record(kind, { username, ip }); }
  catch { journalWriteFailed = true; console.error('[auth] Не удалось записать журнал попыток входа.'); }
}
const { createConnectionJournal } = require('./connection-journal');
const connectionJournal = createConnectionJournal(db);
try { connectionJournal.cleanup(); } catch { console.error('[audit] Не удалось очистить журнал подключений.'); }
const connectionJournalTimer = setInterval(() => { try { connectionJournal.cleanup(); } catch { console.error('[audit] Не удалось очистить журнал подключений.'); } }, 60 * 60 * 1000);
connectionJournalTimer.unref();
const { rdpTickets, requestOrigin, allowedRequestOrigin, allowedOrigins } = require('./rdp-tickets');
const { createLoginLimiter } = require('./login-limiter');
const loginLimiter = createLoginLimiter();
const { createConnectionSecrets, secureSecretTransport } = require('./connection-secrets');
const secrets = createConnectionSecrets({ db, dataDir: DATA_DIR });
const { signToken, authenticateToken, requireAuth, requireAdmin } = require('./auth');

const router = express.Router();

const VALID_TYPES = ['rdp', 'anydesk', 'rustdesk', 'ssh', 'sftp', 'web'];
const VALID_ROLES = ['admin', 'employee'];
const MAX_DOCUMENT_CONTENT_BYTES = 1024 * 1024;
const clean = (v, max = 500) => String(v ?? '').trim().slice(0, max);
const likeEscape = (s) => String(s).replace(/[\\%_]/g, (m) => '\\' + m);

function publicUser(u) {
  return {
    id: u.id,
    username: u.username,
    full_name: u.full_name,
    role: u.role,
    disabled: !!u.disabled,
    must_change_password: !!u.must_change_password,
    created_at: u.created_at,
  };
}

// Express 4 does not catch rejected async handlers.
const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch((err) => {
  if (err.code === 'PASSWORD_BUSY') return res.status(503).json({ error: 'Сервер занят, повторите попытку позже.' });
  next(err);
});
function currentCaller(req, res, admin = false) {
  const header = req.headers.authorization || '';
  const user = authenticateToken(header.startsWith('Bearer ') ? header.slice(7) : null);
  if (!user) { res.status(401).json({ error: 'Требуется авторизация' }); return false; }
  if (admin && user.role !== 'admin') { res.status(403).json({ error: 'Доступно только администраторам' }); return false; }
  return true;
}

// Managed sessions are opt-in until clients can handle refresh and logout.
// Never send a long-lived refresh credential on a direct network HTTP link.
// HTTP sessions have no refresh secret exposed to the client. Their short
// access token still expires, but existing RDP sockets keep their session until
// explicit revocation or the bounded absolute session expiry.
function newManagedSession(user, req) {
  const secure = secureSecretTransport(req);
  const expiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000;
  // Store only a coarse, fixed label; never persist the raw User-Agent.
  const agent = String(req.headers['user-agent'] || '');
  const platform = /Windows NT/i.test(agent) ? 'Windows' : /Android/i.test(agent) ? 'Android' : /iPhone|iPad/i.test(agent) ? 'iOS' : /Macintosh/i.test(agent) ? 'macOS' : /Linux/i.test(agent) ? 'Linux' : 'Неизвестно';
  const clientLabel = /Electron\//i.test(agent) ? `Приложение · ${platform}` : `Клиент · ${platform}`;
  const session = require('./auth-session-runtime').sessions.create(user.id, user.token_version, expiresAt, {peerIp:req.socket.remoteAddress || '', clientLabel});
  if (!session) return null;
  return { token:signToken({sub:user.id, ver:user.token_version, sid:session.id}), session_id:session.id,
    expires_at:session.expiresAt, ...(secure && !user.must_change_password ? { refresh_token:session.refresh } : {}) };
}

/* ============ Авторизация ============ */

router.post('/login', asyncRoute(async (req, res) => {
  const username = clean(req.body?.username, 100);
  const password = String(req.body?.password ?? '');
  const finish = loginLimiter.reserve(req.socket.remoteAddress || 'unknown', username);
  if (!finish) { recordLoginAttempt('blocked', username, req.socket.remoteAddress); console.warn('[auth] Попытка входа отклонена ограничителем.'); res.set('Retry-After', '60'); return res.status(429).json({ error: 'Слишком много попыток входа. Повторите позже.' }); }
  let success = null;
  try {
    if (!username || !password || password.length > 1024) {
      recordLoginAttempt('failed', username, req.socket.remoteAddress);
      return res.status(400).json({ error: 'Укажите логин и пароль (не более 1024 символов)' });
    }
    const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
    const valid = await passwords.verify(password, user?.password_hash || DUMMY);
    const current = user && db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    if (!valid || !current || current.disabled || current.password_hash !== user.password_hash || current.token_version !== user.token_version) {
      success = false;
      recordLoginAttempt('failed', username, req.socket.remoteAddress);
      console.warn('[auth] Неудачная попытка входа.');
      return res.status(401).json({ error: 'Неверный логин или пароль' });
    }
    res.set('Cache-Control', 'no-store');
    const managed = req.body?.managed_session === true ? newManagedSession(current, req) : null;
    if (req.body?.managed_session === true && !managed) return res.status(503).json({error:'Достигнут предел сеансов или учётная запись изменилась.'});
    const token = managed?.token || signToken({ sub: current.id, username: current.username, role: current.role, ver: current.token_version });
    success = true;
    recordLoginAttempt('success', username, req.socket.remoteAddress);
    return res.json({ token, user: publicUser(current), ...(managed || {}) });
  } finally { finish(success); }
}));

// Only administrators receive bounded recent login attempts; the store is per process.
router.get('/security/login-alerts', requireAuth, requireAdmin, (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(loginAlerts.snapshot());
});

// The journal contains sensitive entered usernames and peer addresses.
router.get('/security/login-journal', requireAuth, requireAdmin, (_req, res) => {
  res.set('Cache-Control', 'no-store');
  const before = _req.query.before;
  if (before !== undefined && (typeof before !== 'string' || !/^[1-9]\d{0,15}$/.test(before) || !Number.isSafeInteger(Number(before)))) return res.status(400).json({ error: 'Некорректный указатель журнала.' });
  if (_req.query.includeSuccess !== undefined && _req.query.includeSuccess !== '1') return res.status(400).json({ error: 'Некорректный параметр журнала.' });
  res.json({ ...loginJournal.list(before === undefined ? undefined : Number(before), _req.query.includeSuccess === '1'), supportsSuccess: true, writeFailed: journalWriteFailed });
});

// The client reports these events; do not treat this as tamper-proof audit.
router.post('/connection-journal/start', requireAuth, (req, res) => {
  const id = req.body?.connection_id;
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Некорректное подключение.' });
  const connection = db.prepare('SELECT id, name, type FROM connections WHERE id = ?').get(id);
  if (!connection) return res.status(404).json({ error: 'Подключение не найдено.' });
  const remote = req.body?.remote_username;
  if (remote !== undefined && remote !== null && (typeof remote !== 'string' || remote.length > 256)) return res.status(400).json({ error: 'Некорректный удалённый пользователь.' });
  const remoteUsername = ['rdp', 'ssh', 'sftp'].includes(connection.type) && typeof remote === 'string' ? remote.trim().replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '�') || null : null;
  const journalId = connectionJournal.start(req.user, connection, remoteUsername);
  res.set('Cache-Control', 'no-store'); return res.status(201).json({ id: journalId });
});
router.post('/connection-journal/:id/event', requireAuth, (req, res) => {
  const id = Number(req.params.id), event = req.body?.event;
  if (!Number.isSafeInteger(id) || id < 1 || !['connected', 'failed', 'ended', 'unknown'].includes(event)) return res.status(400).json({ error: 'Некорректное событие.' });
  if (!connectionJournal.event(req.user, id, event)) return res.status(404).json({ error: 'Событие недоступно или сеанс уже завершён.' });
  res.set('Cache-Control', 'no-store'); return res.json({ ok: true });
});
router.get('/connection-journal', requireAuth, requireAdmin, (req, res) => {
  const q = req.query;
  const filters = {};
  for (const key of ['before', 'from', 'to']) {
    if (q[key] === undefined) continue;
    if (typeof q[key] !== 'string' || !/^\d{1,16}$/.test(q[key]) || !Number.isSafeInteger(Number(q[key])) || (key === 'before' && Number(q[key]) < 1)) return res.status(400).json({ error: 'Некорректный фильтр журнала.' });
    filters[key] = Number(q[key]);
  }
  for (const key of ['username', 'remote_username', 'connection', 'type', 'outcome']) {
    if (q[key] === undefined) continue;
    if (typeof q[key] !== 'string' || q[key].length > (key === 'remote_username' ? 256 : 100)) return res.status(400).json({ error: 'Некорректный фильтр журнала.' });
    filters[key] = q[key].trim();
  }
  if (filters.type && !VALID_TYPES.includes(filters.type)) return res.status(400).json({ error: 'Некорректный тип.' });
  if (filters.outcome && !['pending','connected','failed','unknown'].includes(filters.outcome)) return res.status(400).json({ error: 'Некорректный результат.' });
  if (filters.from !== undefined && filters.to !== undefined && filters.from >= filters.to) return res.status(400).json({ error: 'Некорректный период.' });
  res.set('Cache-Control', 'no-store'); return res.json(connectionJournal.list(filters));
});

// Reauthenticate an existing managed session after an access token expired.
// The session id is not a credential: password, account state, version, and
// session ownership are all checked. It does not restore revoked sessions or
// expose a refresh secret on an unencrypted network connection.
router.post('/auth/reauth', asyncRoute(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const username = clean(req.body?.username, 100);
  const password = req.body?.password;
  const sessionId = req.body?.session_id;
  const ip = req.socket.remoteAddress || 'unknown';
  const finish = loginLimiter.reserve(ip, username);
  if (!finish) { recordLoginAttempt('blocked', username, ip); res.set('Retry-After', '60'); return res.status(429).json({error:'Слишком много попыток. Повторите позже.'}); }
  let success = null;
  try {
    if (!username || typeof password !== 'string' || !password || password.length > 1024 || typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(sessionId)) {
      success = false; recordLoginAttempt('failed', username, ip);
      return res.status(401).json({error:'Не удалось подтвердить сеанс.'});
    }
    const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
    const valid = await passwords.verify(password, user?.password_hash || DUMMY);
    const {sessions} = require('./auth-session-runtime');
    let current, allowed = false;
    db.exec('BEGIN IMMEDIATE');
    try {
      current = user && db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
      allowed = !!(valid && current && !current.disabled && !current.must_change_password &&
        current.password_hash === user.password_hash && current.token_version === user.token_version &&
        sessions.valid(current.id, current.token_version, sessionId));
      db.exec('COMMIT');
    } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
    if (!allowed) { success = false; recordLoginAttempt('failed', username, ip); return res.status(401).json({error:'Не удалось подтвердить сеанс.'}); }
    success = true; recordLoginAttempt('success', username, ip);
    return res.json({token:signToken({sub:current.id, ver:current.token_version, sid:sessionId}), session_id:sessionId, user:publicUser(current)});
  } finally { finish(success); }
}));

// Refresh uses a one-time secret and only direct HTTPS or local loopback.
// A lost refresh response requires login again; retrying the old secret fails.
router.post('/auth/refresh', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!secureSecretTransport(req)) return res.status(403).json({error:'Обновление сеанса требует HTTPS или локального подключения.'});
  const result = require('./auth-session-runtime').sessions.rotate(req.body?.refresh_token);
  if (!result) return res.status(401).json({error:'Сеанс недействителен. Войдите снова.'});
  return res.json({token:signToken({sub:result.userId, ver:result.tokenVersion, sid:result.id}),
    session_id:result.id, expires_at:result.expiresAt, refresh_token:result.refresh});
});

router.get('/auth/sessions', requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const sessions = require('./auth-session-runtime').sessions.list(req.user.id).map(row => ({...row, current:row.id === req.user.sessionId}));
  return res.json({sessions, legacy_current:!req.user.sessionId});
});
// Recheck the caller under the same write lock as the mutation. Without it,
// another process could revoke this session between requireAuth and the write.
function sessionMutation(req, res, mutate) {
  res.set('Cache-Control', 'no-store');
  db.exec('BEGIN IMMEDIATE');
  let result;
  try {
    if (!currentCaller(req, res)) { db.exec('ROLLBACK'); return; }
    result = mutate();
    db.exec('COMMIT');
  } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
  if (result.event) authEvents.emit(...result.event);
  return res.status(result.status || 200).json(result.body || {ok:true});
}
router.post('/auth/sessions/revoke', requireAuth, (req, res) => {
  // Initialize schema before opening the write transaction.
  const { sessions } = require('./auth-session-runtime');
  return sessionMutation(req, res, () => {
    const id = req.body?.session_id;
    if (!sessions.revoke(req.user.id, id)) return {status:404, body:{error:'Сеанс не найден.'}};
    return {event:['session-revoked', req.user.id, id]};
  });
});

// Legacy tokens have no individual identity, so their logout keeps its old
// global semantics. Managed sessions revoke only the calling session.
router.post('/auth/logout', requireAuth, (req, res) => {
  const sessions = req.user.sessionId ? require('./auth-session-runtime').sessions : null;
  return sessionMutation(req, res, () => {
    if (sessions) {
      if (!sessions.revoke(req.user.id, req.user.sessionId)) return {status:401, body:{error:'Требуется авторизация'}};
      return {event:['session-revoked', req.user.id, req.user.sessionId]};
    }
    const result = db.prepare("UPDATE users SET token_version = token_version + 1, updated_at = datetime('now') WHERE id = ? AND token_version = ?").run(req.user.id, req.user.tokenVersion);
    if (!result.changes) return {status:401, body:{error:'Требуется авторизация'}};
    return {event:['revoked', req.user.id]};
  });
});
router.post('/auth/logout-all', requireAuth, (req, res) => sessionMutation(req, res, () => {
  const result = db.prepare("UPDATE users SET token_version = token_version + 1, updated_at = datetime('now') WHERE id = ? AND token_version = ?").run(req.user.id, req.user.tokenVersion);
  if (!result.changes) return {status:401, body:{error:'Требуется авторизация'}};
  return {event:['revoked', req.user.id]};
}));

// Configuration is read by authenticated clients; only admins can change it.
// A valid value always keeps locking enabled and is shared via the server DB.
router.get('/security/lock-settings', requireAuth, (_req, res) => {
  res.set('Cache-Control', 'no-store');
  return res.json({idle_minutes:db.prepare('SELECT idle_lock_minutes FROM security_settings WHERE id = 1').get().idle_lock_minutes});
});
router.put('/security/lock-settings', requireAuth, requireAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const minutes = req.body?.idle_minutes;
  if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 1440) return res.status(400).json({error:'Укажите целое число минут от 1 до 1440.'});
  // Protect against concurrent revocation of an admin session in another process.
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!currentCaller(req, res, true)) { db.exec('ROLLBACK'); return; }
    db.prepare('UPDATE security_settings SET idle_lock_minutes = ? WHERE id = 1').run(minutes);
    db.exec('COMMIT');
  } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
  return res.json({idle_minutes:minutes});
});

// Reauthentication never extends or replaces a session. A stale or revoked
// token cannot unlock, including when it is revoked during async scrypt.
// Failed/blocked reauthentication shares the login limiter and login alert
// journal so administrators can see those failed password attempts too.
router.post('/auth/unlock', requireAuth, asyncRoute(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const password = req.body?.password;
  const ip = req.socket.remoteAddress || 'unknown';
  const finish = loginLimiter.reserve(ip, req.user.username);
  if (!finish) { recordLoginAttempt('blocked', req.user.username, ip); res.set('Retry-After', '60'); return res.status(429).json({error:'Слишком много попыток. Повторите позже.'}); }
  let success = null;
  try {
    if (typeof password !== 'string' || !password || password.length > 1024) {
      success = false; recordLoginAttempt('failed', req.user.username, ip);
      return res.status(403).json({error:'Неверный пароль.', code:'INVALID_PASSWORD'});
    }
    const user = db.prepare('SELECT password_hash, disabled, token_version FROM users WHERE id = ?').get(req.user.id);
    const valid = await passwords.verify(password, user?.password_hash || DUMMY);
    db.exec('BEGIN IMMEDIATE');
    let current;
    try {
      if (!currentCaller(req, res)) { db.exec('ROLLBACK'); return; }
      current = db.prepare('SELECT password_hash, disabled, token_version FROM users WHERE id = ?').get(req.user.id);
      db.exec('COMMIT');
    } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
    if (!current || current.disabled || current.token_version !== req.user.tokenVersion || current.password_hash !== user?.password_hash) return res.status(401).json({error:'Требуется авторизация'});
    if (!valid) { success = false; recordLoginAttempt('failed', req.user.username, ip); return res.status(403).json({error:'Неверный пароль.', code:'INVALID_PASSWORD'}); }
    success = true;
    return res.json({ok:true});
  } finally { finish(success); }
}));

router.get('/me', requireAuth, (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
  res.set('Cache-Control', 'no-store');
  res.json({ user: publicUser(user), session_id: req.user.sessionId || null });
});

router.post('/change-password', requireAuth, asyncRoute(async (req, res) => {
  const current = String(req.body?.current_password ?? '');
  const next = req.body?.new_password;
  if (typeof next !== 'string') return res.status(400).json({ error: 'Укажите новый пароль.' });
  if (current.length > 1024 || next.length > 1024) return res.status(400).json({ error: 'Пароль не должен превышать 1024 символа' });
  if (next === current) return res.status(400).json({ error: 'Новый пароль должен отличаться от текущего' });

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  const policyError = passwordPolicyError(next, user?.username);
  if (policyError) return res.status(400).json({ error: policyError });
  if (!user || !await passwords.verify(current, user.password_hash)) {
    return res.status(400).json({ error: 'Текущий пароль указан неверно' });
  }
  const hash = await passwords.hash(next);
  if (!currentCaller(req, res)) return;
  // The replacement managed session and password update commit together. A
  // failed session creation must not leave a changed password behind.
  if (req.user.sessionId) require('./auth-session-runtime');
  db.exec('BEGIN IMMEDIATE');
  let updated, managed;
  try {
    if (!currentCaller(req, res)) { db.exec('ROLLBACK'); return; }
    const result = db.prepare(`UPDATE users SET password_hash = ?, must_change_password = 0, token_version = token_version + 1, updated_at = datetime('now') WHERE id = ? AND token_version = ? AND password_hash = ?`)
      .run(hash, user.id, user.token_version, user.password_hash);
    if (!result.changes) { db.exec('ROLLBACK'); return res.status(409).json({ error: 'Учётная запись изменилась. Повторите попытку.' }); }
    updated = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    managed = req.user.sessionId ? newManagedSession(updated, req) : null;
    if (req.user.sessionId && !managed) throw new Error('Unable to create replacement session');
    db.exec('COMMIT');
  } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
  authEvents.emit('revoked', user.id);
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, token: managed?.token || signToken({ sub: updated.id, username: updated.username, role: updated.role, ver: updated.token_version }), ...(managed || {}) });
}));

/* ============ Пользователи (только администраторы) ============ */

router.get('/users', requireAuth, requireAdmin, (req, res) => {
  const users = db.prepare('SELECT * FROM users ORDER BY role, username').all();
  res.json({ users: users.map(publicUser) });
});

router.post('/users', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const username = clean(req.body?.username, 100);
  const full_name = clean(req.body?.full_name, 200);
  const password = req.body?.password;
  if (typeof password !== 'string') return res.status(400).json({ error: 'Укажите пароль.' });
  const role = VALID_ROLES.includes(req.body?.role) ? req.body.role : 'employee';

  if (!/^[a-zA-Z0-9_.@-]{3,100}$/.test(username)) {
    return res.status(400).json({ error: 'Логин: минимум 3 символа, латиница/цифры и _ . @ -' });
  }
  const policyError = passwordPolicyError(password, username);
  if (policyError) return res.status(400).json({ error: policyError });

  const exists = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  if (exists) return res.status(409).json({ error: 'Пользователь с таким логином уже существует' });

  const hash = await passwords.hash(password);
  if (!currentCaller(req, res, true)) return;
  if (db.prepare('SELECT id FROM users WHERE username = ?').get(username)) return res.status(409).json({ error: 'Пользователь с таким логином уже существует' });
  const info = db.prepare(
    `INSERT INTO users (username, full_name, password_hash, role, must_change_password)
     VALUES (?, ?, ?, ?, 1)`
  ).run(username, full_name, hash, role);

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
  res.status(201).json({ user: publicUser(user) });
}));

router.put('/users/:id', requireAuth, requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!user) return res.status(404).json({ error: 'Пользователь не найден' });

  const full_name = req.body?.full_name !== undefined ? clean(req.body.full_name, 200) : user.full_name;
  const role = VALID_ROLES.includes(req.body?.role) ? req.body.role : user.role;
  const disabled = req.body?.disabled !== undefined ? (req.body.disabled ? 1 : 0) : user.disabled;

  // Нельзя отключить или понизить самого себя — иначе можно потерять доступ к серверу
  if (user.id === req.user.id && ((role !== 'admin') || disabled)) {
    return res.status(400).json({ error: 'Нельзя отключить или понизить свою учётную запись' });
  }

  db.prepare(`UPDATE users SET full_name = ?, token_version = token_version + CASE WHEN role != ? OR disabled != ? THEN 1 ELSE 0 END, role = ?, disabled = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(full_name, role, disabled, role, disabled, id);
  if (user.role !== role || user.disabled !== disabled) authEvents.emit('revoked', id);
  const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  res.json({ user: publicUser(updated) });
});

router.post('/users/:id/reset-password', requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  const password = req.body?.password;
  if (typeof password !== 'string') return res.status(400).json({ error: 'Укажите пароль.' });
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
  const policyError = passwordPolicyError(password, user.username);
  if (policyError) return res.status(400).json({ error: policyError });

  const hash = await passwords.hash(password);
  if (!currentCaller(req, res, true)) return;
  const result = db.prepare(`UPDATE users SET password_hash = ?, must_change_password = 1, token_version = token_version + 1, updated_at = datetime('now') WHERE id = ? AND token_version = ?`)
    .run(hash, id, user.token_version);
  if (!result.changes) return res.status(409).json({ error: 'Учётная запись изменилась. Повторите попытку.' });
  authEvents.emit('revoked', id);
  res.json({ ok: true });
}));

router.delete('/users/:id', requireAuth, requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) return res.status(400).json({ error: 'Нельзя удалить свою учётную запись' });
  const user = db.prepare('SELECT id FROM users WHERE id = ?').get(id);
  if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  authEvents.emit('revoked', id);
  res.json({ ok: true });
});

// Never accept host, port, user or fingerprint from the client: resolve the
// selected connection and identity again on the server.
router.post('/rdp/certificate/inspect', requireAuth, asyncRoute(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const connectionId = req.body?.connection_id;
  if (!Number.isSafeInteger(connectionId) || connectionId < 1) return res.status(400).json({error:'Некорректное подключение.'});
  const result = await require('./rdp-certificate-runtime').service.inspect({userId:req.user.id, tokenVersion:req.user.tokenVersion, sessionId:req.user.sessionId, connectionId, ip:req.socket.remoteAddress || ''});
  if (!currentCaller(req, res)) return;
  return res.json(result);
}));
router.post('/rdp/certificate/confirm', requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const connectionId = req.body?.connection_id, challenge = req.body?.challenge;
  if (!Number.isSafeInteger(connectionId) || connectionId < 1 || typeof challenge !== 'string' || challenge.length > 128) return res.status(400).json({error:'Некорректное подтверждение.'});
  const result = require('./rdp-certificate-runtime').service.confirm({userId:req.user.id, tokenVersion:req.user.tokenVersion, sessionId:req.user.sessionId, connectionId, ip:req.socket.remoteAddress || ''}, challenge);
  if (!result.ok) return res.status(409).json({error:'Подтверждение устарело или параметры подключения изменились. Повторите проверку.'});
  return res.json({ok:true});
});

// Ticket is bound to the authenticated user, exact connection and socket peer.
router.post('/rdp/ticket', requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const connectionId = req.body?.connection_id;
  if (!Number.isSafeInteger(connectionId) || connectionId < 1) return res.status(400).json({ error: 'Некорректное подключение.' });
  const connection = db.prepare("SELECT id FROM connections WHERE id = ? AND type = 'rdp'").get(connectionId);
  if (!connection) return res.status(404).json({ error: 'RDP-подключение не найдено.' });
  const origin = requestOrigin(req);
  if (!origin.valid) return res.status(400).json({error:'Некорректный источник запроса.'});
  if (!allowedRequestOrigin(req, origin.origin, allowedOrigins)) return res.status(403).json({error:'Источник RDP-подключения не разрешён.'});
  const ticket = rdpTickets.issue({ userId: req.user.id, tokenVersion: req.user.tokenVersion, sessionId: req.user.sessionId, connectionId, ip: req.socket.remoteAddress || '', origin:origin.origin });
  if (!ticket) return res.status(503).json({ error: 'Слишком много ожидающих RDP-подключений.' });
  res.json({ ticket, expires_in: 30 });
});

/* ============ Подключения ============ */

router.get('/connections', requireAuth, (req, res) => {
  const { search, category, type, tag } = req.query;
  let sql = 'SELECT connections.*, EXISTS(SELECT 1 FROM connection_secrets WHERE connection_id = connections.id) AS has_secret FROM connections WHERE 1 = 1';
  const params = [];

  if (VALID_TYPES.includes(type)) { sql += ' AND type = ?'; params.push(type); }
  if (category && category !== 'all') { sql += ' AND category = ?'; params.push(clean(category, 100)); }
  if (search) {
    sql += ' AND (unicode_contains(name, ?) OR unicode_contains(address, ?) OR unicode_contains(description, ?) OR unicode_contains(tags, ?) OR unicode_contains(username, ?))';
    const q = clean(search, 200);
    params.push(q, q, q, q, q);
  }
  if (tag) { sql += " AND (',' || tags || ',') LIKE ? ESCAPE '\\'"; params.push(`%,${likeEscape(clean(tag, 100))},%`); }

  sql += ' ORDER BY category, name';
  res.json({ connections: db.prepare(sql).all(...params) });
});

router.get('/connections/meta', requireAuth, (req, res) => {
  const categories = db.prepare(
    `SELECT category, COUNT(*) AS count FROM connections GROUP BY category ORDER BY category`
  ).all();
  const typeCounts = db.prepare(`SELECT type, COUNT(*) AS count FROM connections GROUP BY type`).all();
  const tagSet = new Set();
  for (const row of db.prepare(`SELECT tags FROM connections WHERE tags <> ''`).all()) {
    for (const t of row.tags.split(',')) { const v = t.trim(); if (v) tagSet.add(v); }
  }
  res.json({ categories, typeCounts, tags: [...tagSet].sort((a, b) => a.localeCompare(b, 'ru')) });
});

router.post('/connections', requireAuth, requireAdmin, (req, res) => {
  const data = validateConnection(req.body);
  if (data.error) return res.status(400).json({ error: data.error });
  const info = db.prepare(
    `INSERT INTO connections (type, name, address, port, category, tags, username, description, rustdesk_server, rustdesk_key, domain, created_by)
     VALUES (@type, @name, @address, @port, @category, @tags, @username, @description, @rustdesk_server, @rustdesk_key, @domain, @created_by)`
  ).run({ ...data.value, created_by: req.user.id });
  const row = db.prepare('SELECT * FROM connections WHERE id = ?').get(info.lastInsertRowid);
  res.status(201).json({ connection: row });
});

router.put('/connections/:id', requireAuth, requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM connections WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Подключение не найдено' });
  const data = validateConnection({ ...existing, ...req.body });
  if (data.error) return res.status(400).json({ error: data.error });
  // Changing the target or identity must not silently send an old password to
  // another account or service. Keep the update and secret removal atomic.
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `UPDATE connections SET type=@type, name=@name, address=@address, port=@port, category=@category,
         tags=@tags, username=@username, description=@description, rustdesk_server=@rustdesk_server, rustdesk_key=@rustdesk_key, domain=@domain, updated_at = datetime('now')
       WHERE id = @id`
    ).run({ ...data.value, id });
    if (['type', 'address', 'port', 'username', 'domain'].some((key) => (existing[key] || '') !== (data.value[key] || ''))) secrets.remove(id);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  const row = db.prepare('SELECT * FROM connections WHERE id = ?').get(id);
  res.json({ connection: row });
});

// Passwords never appear in connection lists, search results or logs. A secret
// is available to active authorized employees on an explicitly secure channel.
function secretAccess(req, res, next) {
  res.set('Cache-Control', 'no-store');
  if (!secureSecretTransport(req)) return res.status(403).json({ error: 'Для паролей требуется HTTPS непосредственно к серверу или локальное подключение.' });
  const user = db.prepare('SELECT role, disabled, must_change_password FROM users WHERE id = ?').get(req.user.id);
  if (!user || user.disabled || user.must_change_password) return res.status(403).json({ error: 'Учётная запись недоступна или необходимо сменить пароль.' });
  req.user.role = user.role;
  next();
}
router.get('/connections/:id/secret', requireAuth, secretAccess, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || !db.prepare('SELECT id FROM connections WHERE id = ?').get(id)) return res.status(404).json({ error: 'Подключение не найдено' });
  try { return res.json({ password: secrets.read(id) }); }
  catch (error) { console.error('Не удалось расшифровать пароль подключения:', id); return res.status(500).json({ error: 'Не удалось открыть хранилище паролей.' }); }
});
router.put('/connections/:id/secret', requireAuth, secretAccess, requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || !db.prepare('SELECT id FROM connections WHERE id = ?').get(id)) return res.status(404).json({ error: 'Подключение не найдено' });
  const password = req.body?.password;
  if (typeof password !== 'string' || !password || Buffer.byteLength(password, 'utf8') > 8192) return res.status(400).json({ error: 'Укажите пароль длиной до 8192 байт.' });
  try { secrets.save(id, password); return res.json({ ok: true }); }
  catch (error) { console.error('Не удалось сохранить пароль подключения:', id); return res.status(500).json({ error: 'Не удалось сохранить пароль подключения.' }); }
});
router.delete('/connections/:id/secret', requireAuth, secretAccess, requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || !db.prepare('SELECT id FROM connections WHERE id = ?').get(id)) return res.status(404).json({ error: 'Подключение не найдено' });
  secrets.remove(id);
  return res.json({ ok: true });
});

router.delete('/connections/:id', requireAuth, requireAdmin, (req, res) => {
  const info = db.prepare('DELETE FROM connections WHERE id = ?').run(Number(req.params.id));
  if (info.changes === 0) return res.status(404).json({ error: 'Подключение не найдено' });
  res.json({ ok: true });
});

/** Теги: храним через запятую без пробелов — так одинаково работают фильтр и точный поиск */
function normalizeTags(tags) {
  return String(tags ?? '')
    .split(',')
    .map((t) => t.trim().slice(0, 50))
    .filter(Boolean)
    .slice(0, 20)
    .join(',');
}

function validateConnection(body) {
  const type = clean(body.type, 20);
  if (!VALID_TYPES.includes(type)) return { error: 'Тип должен быть: rdp, anydesk, rustdesk, ssh, sftp или web' };
  const name = clean(body.name, 200);
  const address = clean(body.address, 300);
  if (!name) return { error: 'Укажите название' };
  if (!address) return { error: 'Укажите адрес / ID' };
  if (type === 'web') {
    let url; try { url = new URL(address); } catch { return { error: 'Укажите полный HTTPS-адрес веб-приложения.' }; }
    if (url.protocol !== 'https:' || url.username || url.password || /[\x00-\x20\x7f]/.test(address)) return { error: 'Веб-приложению требуется HTTPS-адрес без логина и пароля.' };
  }

  let port = body.port === null || body.port === undefined || body.port === '' ? null : Number(body.port);
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    return { error: 'Порт должен быть целым числом от 1 до 65535' };
  }
  if (!['rdp', 'ssh', 'sftp'].includes(type)) port = null;
  if (type === 'rdp' && port === null) port = 3389;
  if ((type === 'ssh' || type === 'sftp') && port === null) port = 22;
  if ((type === 'ssh' || type === 'sftp') && (/[\s\/@?#\x00-\x1f]/.test(address) || address.length > 253)) return { error: 'Укажите имя или IP SSH-сервера без порта и протокола.' };

  const domain = type === 'rdp' ? clean(body.domain, 150) : '';
  if (/[\x00-\x1f\x7f\\/@]/.test(domain)) return { error: 'Недопустимое имя домена RDP.' };

  const rustdesk_server = type === 'rustdesk' ? clean(body.rustdesk_server, 300) : '';
  const rustdesk_key = type === 'rustdesk' ? clean(body.rustdesk_key, 128) : '';
  if (Boolean(rustdesk_server) !== Boolean(rustdesk_key)) return { error: 'Укажите сервер ID и публичный ключ RustDesk вместе.' };
  if (rustdesk_server) {
    let server;
    try { server = new URL(`http://${rustdesk_server}`); } catch { return { error: 'Некорректный сервер ID RustDesk.' }; }
    if (/[\\/?#@\s]/.test(rustdesk_server) || !server.hostname || Number(server.port || 21116) > 65532) return { error: 'Некорректный сервер ID RustDesk.' };
    if (!/^[A-Za-z0-9+/]{43}=$/.test(rustdesk_key) || Buffer.from(rustdesk_key, 'base64').length !== 32 || Buffer.from(rustdesk_key, 'base64').toString('base64') !== rustdesk_key) return { error: 'Укажите публичный ключ RustDesk id_ed25519.pub.' };
  }

  return {
    value: {
      type,
      name,
      address,
      port,
      category: clean(body.category, 100) || 'Общее',
      tags: normalizeTags(body.tags),
      username: clean(body.username, 150),
      domain,
      description: clean(body.description, 2000),
      rustdesk_server,
      rustdesk_key,
    },
  };
}

/* ============ Документация ============ */

router.get('/documents', requireAuth, (req, res) => {
  const { search, category } = req.query;
  let sql = `SELECT id, title, category, created_at, updated_at,
                    substr(content, 1, 200) AS preview FROM documents WHERE 1 = 1`;
  const params = [];
  if (category && category !== 'all') { sql += ' AND category = ?'; params.push(clean(category, 100)); }
  if (search) {
    sql += ' AND (unicode_contains(title, ?) OR unicode_contains(content, ?))';
    const q = clean(search, 200);
    params.push(q, q);
  }
  sql += ' ORDER BY updated_at DESC';
  const documents = db.prepare(sql).all(...params);
  const categories = db.prepare(
    `SELECT category, COUNT(*) AS count FROM documents GROUP BY category ORDER BY category`
  ).all();
  res.json({ documents, categories });
});

router.get('/documents/:id', requireAuth, (req, res) => {
  const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(Number(req.params.id));
  if (!doc) return res.status(404).json({ error: 'Документ не найден' });
  res.json({ document: doc });
});

router.post('/documents', requireAuth, requireAdmin, (req, res) => {
  const title = clean(req.body?.title, 300);
  if (!title) return res.status(400).json({ error: 'Укажите заголовок' });
  const content = String(req.body?.content ?? '');
  if (Buffer.byteLength(content, 'utf8') > MAX_DOCUMENT_CONTENT_BYTES) return res.status(413).json({ error: 'Содержимое документа превышает 1 МиБ в UTF-8.', code: 'DOCUMENT_TOO_LARGE' });
  const info = db.prepare(
    `INSERT INTO documents (title, category, content, created_by) VALUES (?, ?, ?, ?)`
  ).run(title, clean(req.body?.category, 100) || 'Общая', content, req.user.id);
  const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(info.lastInsertRowid);
  res.status(201).json({ document: doc });
});

router.put('/documents/:id', requireAuth, requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(id);
  if (!doc) return res.status(404).json({ error: 'Документ не найден' });
  const title = req.body?.title !== undefined ? clean(req.body.title, 300) : doc.title;
  if (!title) return res.status(400).json({ error: 'Заголовок не может быть пустым' });
  const content = req.body?.content !== undefined ? String(req.body.content) : doc.content;
  // Existing oversized documents may be saved unchanged or reduced, never grown.
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > MAX_DOCUMENT_CONTENT_BYTES && bytes > Buffer.byteLength(doc.content, 'utf8')) return res.status(413).json({ error: 'Содержимое документа превышает 1 МиБ в UTF-8; существующий документ можно сохранить без увеличения размера.', code: 'DOCUMENT_TOO_LARGE' });
  db.prepare(
    `UPDATE documents SET title = ?, category = ?, content = ?, updated_at = datetime('now') WHERE id = ?`
  ).run(
    title,
    req.body?.category !== undefined ? (clean(req.body.category, 100) || 'Общая') : doc.category,
    content,
    id
  );
  res.json({ document: db.prepare('SELECT * FROM documents WHERE id = ?').get(id) });
});

router.delete('/documents/:id', requireAuth, requireAdmin, (req, res) => {
  const info = db.prepare('DELETE FROM documents WHERE id = ?').run(Number(req.params.id));
  if (info.changes === 0) return res.status(404).json({ error: 'Документ не найден' });
  res.json({ ok: true });
});

/* ============ Статистика (для серверной панели) ============ */

router.get('/stats', requireAuth, (req, res) => {
  const count = (t) => db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c;
  res.json({
    connections: count('connections'),
    documents: count('documents'),
    users: count('users'),
    admins: db.prepare(`SELECT COUNT(*) AS c FROM users WHERE role = 'admin'`).get().c,
  });
});

module.exports = router;
