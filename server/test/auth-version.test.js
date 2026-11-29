'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-auth-migration-'));
process.env.RDP_MANAGER_DATA = dir;
process.env.RDP_MANAGER_SECRET = 'auth-test-secret';
const old = new DatabaseSync(path.join(dir, 'rdp-manager.db'));
old.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, full_name TEXT NOT NULL DEFAULT '', password_hash TEXT NOT NULL, role TEXT NOT NULL, must_change_password INTEGER NOT NULL DEFAULT 0, disabled INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')));
INSERT INTO users (username, password_hash, role) VALUES ('user', 'dummy', 'employee');`);
old.close();
const { db } = require('../src/db');
const { authenticateToken, signToken, verifyToken, tokenTtl } = require('../src/auth');

test('migration, fresh roles and token revocation fail closed', (t) => {
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(db.prepare('SELECT token_version FROM users WHERE id = 1').get().token_version, 0);
  assert.equal(authenticateToken(signToken({ sub: 1, role: 'admin' })), null);
  const token = signToken({ sub: 1, username: 'forged', role: 'admin', ver: 0 });
  assert.equal(authenticateToken(token).role, 'employee');
  assert.equal(authenticateToken(token).username, 'user');
  db.prepare('UPDATE users SET disabled = 1 WHERE id = 1').run();
  assert.equal(authenticateToken(token), null);
  db.prepare('UPDATE users SET disabled = 0, token_version = token_version + 1 WHERE id = 1').run();
  assert.equal(authenticateToken(token), null);
  const fresh = signToken({ sub: 1, ver: 1 });
  assert.equal(authenticateToken(fresh).role, 'employee');
  db.prepare('DELETE FROM users WHERE id = 1').run();
  assert.equal(authenticateToken(fresh), null);
});


test('access tokens are capped at one hour, old long-lived tokens are rejected', () => {
  const crypto = require('node:crypto');
  assert.equal(tokenTtl('900'), 900); assert.throws(() => tokenTtl('60')); assert.equal(tokenTtl('3600'), 3600);
  assert.throws(() => tokenTtl('0')); assert.throws(() => tokenTtl('abc'));
  const oldWarn = console.warn; console.warn = () => {};
  try { assert.equal(tokenTtl('43200'), 3600); } finally { console.warn = oldWarn; }
  const now = Math.floor(Date.now() / 1000);
  const create = payload => {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const signature = crypto.createHmac('sha256', process.env.RDP_MANAGER_SECRET).update(`${header}.${body}`).digest('base64url');
    return `${header}.${body}.${signature}`;
  };
  assert.ok(verifyToken(signToken({ sub: 1, ver: 0 })));
  assert.equal(verifyToken(create({ sub: 1, ver: 0, exp: now + 43200 })), null);
  assert.equal(verifyToken(create({ sub: 1, ver: 0, iat: now, exp: now + 3601 })), null);
  assert.equal(verifyToken(create({ sub: 1, ver: 0, iat: now - 3600, exp: now })), null);
});
