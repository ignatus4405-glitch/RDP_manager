'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createConnectionJournal } = require('../src/connection-journal');
function setup(options = {}) {
  const db = new DatabaseSync(':memory:');
  db.function('unicode_contains', (value, query) => String(value).toLowerCase().includes(String(query).toLowerCase()) ? 1 : 0);
  db.exec(`CREATE TABLE connection_session_journal (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, token_version INTEGER NOT NULL, username TEXT NOT NULL, remote_username TEXT, connection_id INTEGER NOT NULL, connection_name TEXT NOT NULL, connection_type TEXT NOT NULL, started_at INTEGER NOT NULL, connected_at INTEGER, ended_at INTEGER, outcome TEXT NOT NULL)`);
  return { db, journal: createConnectionJournal(db, options) };
}
test('connection journal preserves lifecycle, ownership, snapshots and filters', () => {
  let time = 1000; const { db, journal } = setup({ now: () => time });
  try {
    const user = { id: 1, tokenVersion: 2, username: 'Иван' }, connection = { id: 4, name: 'Сервер Один', type: 'ssh' };
    const id = journal.start(user, connection, 'DOMAIN\\alice'); time = 2000;
    assert.equal(journal.event({ ...user, id: 2 }, id, 'connected'), 0);
    assert.equal(journal.event({ ...user, tokenVersion: 3 }, id, 'connected'), 0);
    assert.equal(journal.event(user, id, 'connected'), 1); time = 4000;
    assert.equal(journal.event(user, id, 'ended'), 1); assert.equal(journal.event(user, id, 'ended'), 0);
    const row = journal.list({ username: 'ИВАН', remote_username: 'ALICE', connection: 'ОДИН', type: 'ssh', outcome: 'connected', from: 1000, to: 1001 }).events[0];
    assert.deepEqual({ ...row }, { id, username: 'Иван', remote_username: 'DOMAIN\\alice', connection_id: 4, connection_name: 'Сервер Один', connection_type: 'ssh', started_at: 1000, connected_at: 2000, ended_at: 4000, outcome: 'connected' });
    assert.equal(journal.list({ type: 'rdp' }).events.length, 0);
    assert.equal(journal.list({ from: 1001 }).events.length, 0);
    time = 5000; const unknown = journal.start(user, { ...connection, type: 'anydesk' }); journal.event(user, unknown, 'unknown');
    const other = journal.list({ outcome: 'unknown' }).events[0]; assert.equal(other.ended_at, null);
    const failed = journal.start(user, connection); assert.equal(journal.event(user, failed, 'failed'), 1); assert.equal(journal.event(user, failed, 'connected'), 0);
  } finally { db.close(); }
});

test('connection journal retention and cursor paging are bounded', () => {
  let time = 1000; const { db, journal } = setup({ now: () => time, maxEntries: 205, maxAgeMs: 1000 });
  try {
    for (let i = 0; i < 210; i++) journal.start({ id: 1, tokenVersion: 1, username: 'user' }, { id: 1, name: `name${i}`, type: 'rdp' });
    const first = journal.list(), second = journal.list({ before: first.nextCursor });
    assert.equal(first.events.length, 200); assert.equal(second.events.length, 5); assert.equal(second.nextCursor, null);
    time = 2001; assert.equal(journal.list().events.length, 0);
  } finally { db.close(); }
});

test('upgrade preserves existing connection records and leaves old remote usernames unknown', () => {
  const { spawnSync } = require('node:child_process');
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-connection-migrate-'));
  const file = path.join(dir, 'rdp-manager.db');
  try {
    let db = new DatabaseSync(file);
    db.exec(`CREATE TABLE connection_session_journal (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, token_version INTEGER NOT NULL, username TEXT NOT NULL, connection_id INTEGER NOT NULL, connection_name TEXT NOT NULL, connection_type TEXT NOT NULL, started_at INTEGER NOT NULL, connected_at INTEGER, ended_at INTEGER, outcome TEXT NOT NULL);
      INSERT INTO connection_session_journal VALUES (17, 1, 0, 'manager', 5, 'old server', 'rdp', 1000, 2000, 4000, 'connected')`);
    db.close();
    for (let i = 0; i < 2; i++) {
      const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', "require('./server/src/db').db.close()"], { cwd: path.join(__dirname, '../..'), env: { ...process.env, RDP_MANAGER_DATA: dir }, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
    }
    db = new DatabaseSync(file);
    try {
      const row = db.prepare('SELECT * FROM connection_session_journal').get();
      assert.equal(row.id, 17); assert.equal(row.username, 'manager'); assert.equal(row.remote_username, null); assert.equal(row.outcome, 'connected');
    } finally { db.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
