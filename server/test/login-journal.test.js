'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createLoginJournal } = require('../src/login-journal');

test('journal persists, limits entries, expires them and excludes password', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-journal-')); const file = path.join(dir, 'test.db');
  let db = new DatabaseSync(file); let time = 1000;
  try {
    db.exec("CREATE TABLE login_journal (id INTEGER PRIMARY KEY AUTOINCREMENT, occurred_at INTEGER NOT NULL, kind TEXT NOT NULL, username TEXT NOT NULL, ip TEXT NOT NULL)");
    let journal = createLoginJournal(db, { now: () => time, maxEntries: 2, maxAgeMs: 1000 });
    journal.record('failed', { username: 'older', ip: '127.0.0.1', password: 'secret' });
    journal.record('failed', { username: 'user\nX', ip: '::ffff:192.0.2.1', password: 'secret' });
    journal.record('blocked', { username: '<script>', ip: '::1' });
    assert.equal(journal.list().events.length, 2); assert.ok(!JSON.stringify(journal.list()).includes('secret'));
    assert.equal(journal.list().events[1].username, 'user�X'); assert.equal(journal.list().events[1].ip, '192.0.2.1');
    db.close(); db = new DatabaseSync(file); journal = createLoginJournal(db, { now: () => time, maxEntries: 2, maxAgeMs: 1000 });
    assert.equal(journal.list().events[0].username, '<script>'); time += 1001; assert.deepEqual(journal.list().events, []);
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('journal pages newest-first without duplicates', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE login_journal (id INTEGER PRIMARY KEY AUTOINCREMENT, occurred_at INTEGER NOT NULL, kind TEXT NOT NULL, username TEXT NOT NULL, ip TEXT NOT NULL)');
    const journal = createLoginJournal(db); for (let i = 0; i < 205; i++) journal.record('failed', { username: `user${i}`, ip: '::1' });
    const first = journal.list(), second = journal.list(first.nextCursor);
    assert.equal(first.events.length, 200); assert.equal(second.events.length, 5); assert.equal(second.nextCursor, null);
    assert.equal(first.events[0].username, 'user204'); assert.equal(second.events[4].username, 'user0');
    assert.equal(new Set([...first.events, ...second.events].map(x => x.id)).size, 205);
  } finally { db.close(); }
});

test('v1.4.31 journal migrates atomically, preserving IDs and allowing successes after restart', () => {
  const { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-journal-migrate-')); const file = path.join(dir, 'rdp-manager.db');
  try {
    let db = new DatabaseSync(file);
    db.exec(`CREATE TABLE login_failure_journal (id INTEGER PRIMARY KEY AUTOINCREMENT, occurred_at INTEGER NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('failed','blocked')), username TEXT NOT NULL, ip TEXT NOT NULL);
      INSERT INTO login_failure_journal VALUES (12, 1000, 'failed', 'before', '127.0.0.1');`); db.close();
    const script = `const {db}=require('./server/src/db'); db.close();`;
    for (let i = 0; i < 2; i++) {
      const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', script], { cwd: path.join(__dirname, '../..'), env: { ...process.env, RDP_MANAGER_DATA: dir }, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
    }
    db = new DatabaseSync(file);
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='login_failure_journal'").get().n, 0);
      const journal = createLoginJournal(db, { now: () => 1000 });
      assert.equal(journal.list().events[0].id, 12); assert.equal(journal.list().events[0].username, 'before');
      journal.record('success', { username: 'after', ip: '::1' });
      assert.equal(journal.list().events[0].kind, 'success');
      assert.deepEqual(journal.list(undefined, false).events.map(e => e.kind), ['failed']);
    } finally { db.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
