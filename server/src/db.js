'use strict';
/**
 * Подключение к SQLite (встроенный node:sqlite, без нативных зависимостей).
 * Файл базы создаётся в server/data/ (или в каталоге из RDP_MANAGER_DATA).
 */
const path = require('path');
const fs = require('fs');
const { passwords } = require('./password-hasher');
const { passwordPolicyError } = require('./password-policy');
const { DatabaseSync } = require('node:sqlite');
const { APP_HOME } = require('./paths');
const { createTokenSecretProvider } = require('./token-secret');

const DATA_DIR = process.env.RDP_MANAGER_DATA
  ? path.resolve(process.env.RDP_MANAGER_DATA)
  : path.join(APP_HOME, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'rdp-manager.db'));
db.exec('PRAGMA busy_timeout = 5000;');
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
// SQLite's built-in LIKE only case-folds ASCII.
db.function('unicode_contains', { deterministic: true }, (value, query) => String(value ?? '').normalize('NFC').toLowerCase().includes(String(query ?? '').normalize('NFC').toLowerCase()) ? 1 : 0);

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  username            TEXT NOT NULL UNIQUE,
  full_name           TEXT NOT NULL DEFAULT '',
  password_hash       TEXT NOT NULL,
  role                TEXT NOT NULL DEFAULT 'employee' CHECK (role IN ('admin', 'employee')),
  must_change_password INTEGER NOT NULL DEFAULT 0,
  disabled            INTEGER NOT NULL DEFAULT 0,
  token_version       INTEGER NOT NULL DEFAULT 0,
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS security_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  idle_lock_minutes INTEGER NOT NULL DEFAULT 15 CHECK (idle_lock_minutes BETWEEN 1 AND 1440)
);
INSERT OR IGNORE INTO security_settings (id, idle_lock_minutes) VALUES (1, 15);

CREATE TABLE IF NOT EXISTS login_journal (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('success', 'failed', 'blocked')),
  username TEXT NOT NULL,
  ip TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_journal_time ON login_journal(occurred_at);

CREATE TABLE IF NOT EXISTS connection_session_journal (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  token_version INTEGER NOT NULL,
  username TEXT NOT NULL,
  remote_username TEXT,
  connection_id INTEGER NOT NULL,
  connection_name TEXT NOT NULL,
  connection_type TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  connected_at INTEGER,
  ended_at INTEGER,
  outcome TEXT NOT NULL CHECK (outcome IN ('pending', 'connected', 'failed', 'unknown'))
);
CREATE INDEX IF NOT EXISTS idx_connection_session_journal_time ON connection_session_journal(started_at);

CREATE TABLE IF NOT EXISTS connections (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  type        TEXT NOT NULL CHECK (type IN ('rdp', 'anydesk', 'rustdesk', 'ssh', 'sftp', 'web')),
  name        TEXT NOT NULL,
  address     TEXT NOT NULL,
  port        INTEGER,
  category    TEXT NOT NULL DEFAULT 'Общее',
  tags        TEXT NOT NULL DEFAULT '',
  username    TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_connections_type ON connections(type);
CREATE INDEX IF NOT EXISTS idx_connections_category ON connections(category);

CREATE TABLE IF NOT EXISTS connection_secrets (
  connection_id INTEGER PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
  iv BLOB NOT NULL,
  ciphertext BLOB NOT NULL,
  tag BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS documents (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  title       TEXT NOT NULL,
  category    TEXT NOT NULL DEFAULT 'Общая',
  content     TEXT NOT NULL DEFAULT '',
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_documents_category ON documents(category);
`);

// Migrate the v1.4.31 failure-only journal atomically, including IDs so
// existing pagination remains stable. Multiple starting processes serialize.
db.exec('BEGIN IMMEDIATE');
try {
  const journalColumns = new Set(db.prepare('PRAGMA table_info(connection_session_journal)').all().map(column => column.name));
  if (!journalColumns.has('remote_username')) db.exec('ALTER TABLE connection_session_journal ADD COLUMN remote_username TEXT');
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'login_failure_journal'").get()) {
    db.exec(`INSERT INTO login_journal (id, occurred_at, kind, username, ip)
      SELECT id, occurred_at, kind, username, ip FROM login_failure_journal;
      DROP TABLE login_failure_journal;`);
  }
  db.exec('COMMIT');
} catch (error) { db.exec('ROLLBACK'); throw error; }

// Existing tokens without a version are rejected after this migration.
const userColumns = new Set(db.prepare('PRAGMA table_info(users)').all().map((column) => column.name));
if (!userColumns.has('token_version')) db.exec('ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0');

// Existing databases predate per-connection RustDesk configuration.
const connectionColumns = new Set(db.prepare('PRAGMA table_info(connections)').all().map((column) => column.name));
for (const name of ['rustdesk_server', 'rustdesk_key', 'domain']) {
  if (!connectionColumns.has(name)) db.exec(`ALTER TABLE connections ADD COLUMN ${name} TEXT NOT NULL DEFAULT ''`);
}

// SQLite cannot alter a CHECK constraint in-place. Preserve ids, dependent
// secret rows, timestamps and indexes while upgrading older databases.
const connectionsSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='connections'").get().sql;
if (!connectionsSchema.includes("'ssh'") || !connectionsSchema.includes("'sftp'") || !connectionsSchema.includes("'web'")) {
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE connections_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL CHECK (type IN ('rdp', 'anydesk', 'rustdesk', 'ssh', 'sftp', 'web')),
        name TEXT NOT NULL, address TEXT NOT NULL, port INTEGER,
        category TEXT NOT NULL DEFAULT 'Общее', tags TEXT NOT NULL DEFAULT '',
        username TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '',
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        rustdesk_server TEXT NOT NULL DEFAULT '', rustdesk_key TEXT NOT NULL DEFAULT '', domain TEXT NOT NULL DEFAULT ''
      );
      INSERT INTO connections_new (id, type, name, address, port, category, tags, username, description, created_by, created_at, updated_at, rustdesk_server, rustdesk_key, domain)
      SELECT id, type, name, address, port, category, tags, username, description, created_by, created_at, updated_at, rustdesk_server, rustdesk_key, domain FROM connections;
      DROP TABLE connections;
      ALTER TABLE connections_new RENAME TO connections;
      CREATE INDEX idx_connections_type ON connections(type);
      CREATE INDEX idx_connections_category ON connections(category);`);
    if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Нарушена целостность базы при миграции подключений.');
    db.exec('COMMIT');
  } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
  finally { db.exec('PRAGMA foreign_keys = ON'); }
}

/* ---------- Секрет для подписи токенов ---------- */
const getTokenSecret = createTokenSecretProvider({ dataDir: DATA_DIR });

/* ---------- Первичное наполнение: учётная запись администратора ---------- */
// Provisioning primitive for the future local setup wizard. This does not
// listen on the network or consume secrets from command-line arguments.
// Existing databases are never modified, including during a concurrent setup.
async function provisionInitialAdmin(password) {
  if (db.prepare('SELECT 1 FROM users LIMIT 1').get()) return { created: false };
  const policyError = passwordPolicyError(password, 'admin');
  if (policyError) { const error = new Error(policyError); error.code = 'INITIAL_PASSWORD_POLICY'; throw error; }
  const hash = await passwords.hash(password);
  const result = db.prepare(`INSERT INTO users (username, full_name, password_hash, role, must_change_password)
    SELECT ?, ?, ?, 'admin', 0 WHERE NOT EXISTS (SELECT 1 FROM users)`).run('admin', 'Администратор', hash);
  return { created: result.changes === 1 };
}

async function seedDefaultAdmin() {
  if (db.prepare('SELECT 1 FROM users LIMIT 1').get()) return null;
  const password = process.env.RDP_MANAGER_ADMIN_PASSWORD;
  if (!password) { const error = new Error('Initial administrator setup required'); error.code = 'INITIAL_SETUP_REQUIRED'; throw error; }
  const policyError = passwordPolicyError(password, 'admin');
  if (policyError) { const error = new Error('Initial administrator password does not meet policy'); error.code = 'INITIAL_PASSWORD_POLICY'; throw error; }
  const hash = await passwords.hash(password);
  // Recheck inside the INSERT itself: another process may have created a
  // user while the asynchronous hash was being derived. Never overwrite it.
  const result = db.prepare(`INSERT INTO users (username, full_name, password_hash, role, must_change_password)
    SELECT ?, ?, ?, 'admin', 1 WHERE NOT EXISTS (SELECT 1 FROM users)`).run('admin', 'Администратор', hash);
  return result.changes ? { username: 'admin' } : null;
}

module.exports = { db, DATA_DIR, getTokenSecret, seedDefaultAdmin, provisionInitialAdmin };
