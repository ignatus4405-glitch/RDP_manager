'use strict';
// S-08 session storage for the opt-in managed-session protocol.
// Refresh secrets are random bearer credentials; only their SHA-256 digests
// are stored. All authorization decisions still need to check users in DB.
const crypto = require('node:crypto');
const SECRET_FORMAT = /^[A-Za-z0-9_-]{43}$/;
const digest = value => crypto.createHash('sha256').update(value, 'ascii').digest('hex');
const random = () => crypto.randomBytes(32).toString('base64url');

function createAuthSessionStore(db, { now = Date.now, maxSessions = 100 } = {}) {
  if (!Number.isSafeInteger(maxSessions) || maxSessions < 1 || maxSessions > 1000) throw new TypeError('Invalid session limit');
  db.exec(`CREATE TABLE IF NOT EXISTS auth_sessions (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_version INTEGER NOT NULL,
    refresh_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    peer_ip TEXT NOT NULL DEFAULT '',
    client_label TEXT NOT NULL DEFAULT '',
    CHECK (expires_at > created_at)
  );
  CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);
  CREATE INDEX IF NOT EXISTS idx_auth_sessions_expiry ON auth_sessions(expires_at);`);
  // Upgrade databases created by an earlier build of this branch. Another
  // process may perform the same migration between inspection and ALTER.
  for (const name of ['peer_ip', 'client_label']) {
    if (!db.prepare('PRAGMA table_info(auth_sessions)').all().some(col => col.name === name)) {
      try { db.exec(`ALTER TABLE auth_sessions ADD COLUMN ${name} TEXT NOT NULL DEFAULT ''`); }
      catch (error) { if (!db.prepare('PRAGMA table_info(auth_sessions)').all().some(col => col.name === name)) throw error; }
    }
  }
  const current = `EXISTS (SELECT 1 FROM users u WHERE u.id = auth_sessions.user_id AND u.disabled = 0 AND u.token_version = auth_sessions.token_version)`;
  function create(userId, tokenVersion, expiresAt, metadata = {}) {
    const time = now();
    if (!Number.isSafeInteger(userId) || userId < 1 || !Number.isSafeInteger(tokenVersion) || tokenVersion < 0 || !Number.isSafeInteger(time) || !Number.isSafeInteger(expiresAt) || expiresAt <= time) throw new TypeError('Invalid session parameters');
    const id = random(), refresh = random();
    const peerIp = typeof metadata.peerIp === 'string' ? metadata.peerIp.slice(0, 128) : '';
    const clientLabel = typeof metadata.clientLabel === 'string' ? metadata.clientLabel.slice(0, 64) : '';
    // Conditional INSERT keeps the limit and account check atomic even when
    // other processes use the same SQLite database. Expired records do not
    // count toward the limit; caller schedules physical cleanup separately.
    const result = db.prepare(`INSERT INTO auth_sessions (id, user_id, token_version, refresh_hash, created_at, expires_at, peer_ip, client_label)
      SELECT ?, u.id, u.token_version, ?, ?, ?, ?, ? FROM users u
      WHERE u.id = ? AND u.disabled = 0 AND u.token_version = ?
      AND (SELECT COUNT(*) FROM auth_sessions s WHERE s.user_id = u.id AND s.token_version = u.token_version AND s.expires_at > ?) < ?`)
      .run(id, digest(refresh), time, expiresAt, peerIp, clientLabel, userId, tokenVersion, time, maxSessions);
    return result.changes === 1 ? { id, refresh, expiresAt } : null;
  }
  function valid(userId, tokenVersion, id) {
    if (!Number.isSafeInteger(userId) || !Number.isSafeInteger(tokenVersion) || typeof id !== 'string' || !SECRET_FORMAT.test(id)) return false;
    return !!db.prepare(`SELECT 1 FROM auth_sessions WHERE id = ? AND user_id = ? AND token_version = ? AND expires_at > ? AND ${current}`).get(id, userId, tokenVersion, now());
  }
  function rotate(refresh) {
    if (typeof refresh !== 'string' || !SECRET_FORMAT.test(refresh)) return null;
    const replacement = random();
    // UPDATE ... RETURNING is one SQLite statement: exactly one concurrent
    // rotation wins, even if requests arrive in different server processes.
    const row = db.prepare(`UPDATE auth_sessions SET refresh_hash = ? WHERE refresh_hash = ? AND expires_at > ? AND ${current} AND EXISTS (SELECT 1 FROM users u WHERE u.id = auth_sessions.user_id AND u.must_change_password = 0)
      RETURNING id, user_id, token_version, expires_at`).get(digest(replacement), digest(refresh), now());
    return row ? { id: row.id, userId: row.user_id, tokenVersion: row.token_version, expiresAt: row.expires_at, refresh: replacement } : null;
  }
  function revoke(userId, id) {
    if (!Number.isSafeInteger(userId) || typeof id !== 'string' || !SECRET_FORMAT.test(id)) return false;
    return db.prepare('DELETE FROM auth_sessions WHERE user_id = ? AND id = ?').run(userId, id).changes === 1;
  }
  function revokeAll(userId) {
    if (!Number.isSafeInteger(userId) || userId < 1) throw new TypeError('Invalid user');
    return db.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(userId).changes;
  }
  function list(userId) {
    if (!Number.isSafeInteger(userId) || userId < 1) throw new TypeError('Invalid user');
    return db.prepare(`SELECT id, created_at, expires_at, peer_ip, client_label FROM auth_sessions WHERE user_id = ? AND expires_at > ? AND ${current} ORDER BY created_at DESC, id`).all(userId, now());
  }
  function cleanup() {
    return db.prepare(`DELETE FROM auth_sessions WHERE expires_at <= ? OR NOT ${current}`).run(now()).changes;
  }
  return { create, valid, rotate, revoke, revokeAll, list, cleanup };
}
module.exports = { createAuthSessionStore };
