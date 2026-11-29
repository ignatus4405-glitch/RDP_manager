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
    db.exec("CREATE TABLE login_failure_journal (id INTEGER PRIMARY KEY AUTOINCREMENT, occurred_at INTEGER NOT NULL, kind TEXT NOT NULL, username TEXT NOT NULL, ip TEXT NOT NULL)");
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
    db.exec('CREATE TABLE login_failure_journal (id INTEGER PRIMARY KEY AUTOINCREMENT, occurred_at INTEGER NOT NULL, kind TEXT NOT NULL, username TEXT NOT NULL, ip TEXT NOT NULL)');
    const journal = createLoginJournal(db); for (let i = 0; i < 205; i++) journal.record('failed', { username: `user${i}`, ip: '::1' });
    const first = journal.list(), second = journal.list(first.nextCursor);
    assert.equal(first.events.length, 200); assert.equal(second.events.length, 5); assert.equal(second.nextCursor, null);
    assert.equal(first.events[0].username, 'user204'); assert.equal(second.events[4].username, 'user0');
    assert.equal(new Set([...first.events, ...second.events].map(x => x.id)).size, 205);
  } finally { db.close(); }
});
