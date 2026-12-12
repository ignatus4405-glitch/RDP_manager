'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createAuthSessionStore } = require('../src/auth-session-store');
function setup() {
  let time = 1000;
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON; CREATE TABLE users (id INTEGER PRIMARY KEY, disabled INTEGER NOT NULL DEFAULT 0, must_change_password INTEGER NOT NULL DEFAULT 0, token_version INTEGER NOT NULL DEFAULT 0); INSERT INTO users (id) VALUES (1), (2)');
  return { db, store: createAuthSessionStore(db, { now: () => time, maxSessions: 2 }), setTime: value => { time = value; } };
}
test('sessions are independently owned and secrets rotate once', () => {
  const { db, store } = setup();
  try {
    const first = store.create(1, 0, 10000), second = store.create(1, 0, 10000);
    assert.ok(first && second); assert.equal(store.create(1, 0, 10000), null);
    assert.notEqual(first.id, second.id); assert.notEqual(first.refresh, second.refresh);
    assert.ok(store.valid(1, 0, first.id)); assert.equal(store.valid(2, 0, first.id), false);
    assert.equal(store.revoke(2, first.id), false);
    const rows = db.prepare('SELECT * FROM auth_sessions').all();
    assert.ok(!JSON.stringify(rows).includes(first.refresh)); assert.ok(!JSON.stringify(store.list(1)).includes(first.refresh));
    const rotated = store.rotate(first.refresh);
    assert.equal(rotated.id, first.id); assert.notEqual(rotated.refresh, first.refresh);
    assert.equal(store.rotate(first.refresh), null); assert.ok(store.rotate(rotated.refresh));
    assert.equal(store.revoke(1, first.id), true); assert.equal(store.valid(1, 0, first.id), false);
    assert.equal(store.valid(1, 0, second.id), true); assert.equal(store.list(1).length, 1);
    assert.equal(store.revokeAll(1), 1); assert.equal(store.valid(1, 0, second.id), false);
  } finally { db.close(); }
});

test('expiry, role/password version changes, disabled accounts and cleanup fail closed', () => {
  const { db, store, setTime } = setup();
  try {
    const first = store.create(1, 0, 2000); assert.ok(first);
    assert.equal(store.create(1, 1, 2000), null);
    db.prepare('UPDATE users SET token_version = 1 WHERE id = 1').run();
    assert.equal(store.valid(1, 0, first.id), false); assert.equal(store.rotate(first.refresh), null); assert.equal(store.list(1).length, 0);
    assert.equal(store.cleanup(), 1);
    const second = store.create(1, 1, 2000);
    db.prepare('UPDATE users SET must_change_password = 1 WHERE id = 1').run();
    assert.equal(store.rotate(second.refresh), null);
    db.prepare('UPDATE users SET must_change_password = 0, disabled = 1 WHERE id = 1').run();
    assert.equal(store.rotate(second.refresh), null); assert.equal(store.create(1, 1, 2000), null);
    db.prepare('UPDATE users SET disabled = 0 WHERE id = 1').run();
    setTime(2000); assert.equal(store.valid(1, 1, second.id), false); assert.equal(store.rotate(second.refresh), null); assert.equal(store.cleanup(), 1);
  } finally { db.close(); }
});

test('invalid values never create or rotate a session', () => {
  const { db, store } = setup();
  try {
    assert.throws(() => store.create(1, 0, 1000));
    assert.throws(() => store.create(0, 0, 2000));
    assert.equal(store.rotate('bad'), null); assert.equal(store.rotate(null), null);
    assert.equal(store.valid(1, 0, 'bad'), false); assert.equal(store.revoke(1, 'bad'), false);
    assert.throws(() => store.revokeAll(0)); assert.throws(() => store.list(-1));
  } finally { db.close(); }
});

test('concurrent rotations from separate SQLite connections have exactly one winner', async () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { Worker } = require('node:worker_threads');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-auth-sessions-'));
  const file = path.join(dir, 'sessions.db');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; CREATE TABLE users (id INTEGER PRIMARY KEY, disabled INTEGER NOT NULL DEFAULT 0, must_change_password INTEGER NOT NULL DEFAULT 0, token_version INTEGER NOT NULL DEFAULT 0); INSERT INTO users (id) VALUES (1)');
    const store = createAuthSessionStore(db);
    const session = store.create(1, 0, Date.now() + 60000);
    const gate = new SharedArrayBuffer(4);
    const workerSource = `const { parentPort, workerData } = require('node:worker_threads');
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(workerData.file); db.exec('PRAGMA busy_timeout=5000');
      const store = require(workerData.module).createAuthSessionStore(db);
      parentPort.postMessage('ready'); Atomics.wait(new Int32Array(workerData.gate), 0, 0);
      try { parentPort.postMessage({ result: store.rotate(workerData.refresh) }); } catch (e) { parentPort.postMessage({ error: e.message }); } finally { db.close(); }`;
    const workers = Array.from({ length: 2 }, () => new Worker(workerSource, { eval: true, workerData: { file, module: require.resolve('../src/auth-session-store'), gate, refresh: session.refresh } }));
    const outcomes = workers.map(worker => new Promise((resolve, reject) => {
      worker.on('error', reject);
      worker.on('message', message => { if (message !== 'ready') resolve(message); });
    }));
    await Promise.all(workers.map(worker => new Promise((resolve, reject) => {
      worker.on('error', reject); worker.on('message', message => { if (message === 'ready') resolve(); });
    })));
    Atomics.store(new Int32Array(gate), 0, 1); Atomics.notify(new Int32Array(gate), 0, 2);
    const results = await Promise.all(outcomes);
    assert.equal(results.filter(x => x.result).length, 1);
    assert.equal(results.filter(x => x.result === null).length, 1);
    assert.ok(store.rotate(results.find(x => x.result).result.refresh));
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('existing session schema is upgraded without losing records', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, disabled INTEGER NOT NULL DEFAULT 0, must_change_password INTEGER NOT NULL DEFAULT 0, token_version INTEGER NOT NULL DEFAULT 0);
      INSERT INTO users (id) VALUES (1);
      CREATE TABLE auth_sessions (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), token_version INTEGER NOT NULL, refresh_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      INSERT INTO auth_sessions VALUES ('old-id',1,0,'old-hash',1,9999);`);
    const store = createAuthSessionStore(db, {now:()=>1000});
    assert.equal(store.list(1)[0].peer_ip,''); assert.equal(store.list(1)[0].client_label,'');
    const fresh=store.create(1,0,5000,{peerIp:'192.0.2.4',clientLabel:'Приложение · Windows'});
    const row=store.list(1).find(x=>x.id===fresh.id);
    assert.equal(row.peer_ip,'192.0.2.4'); assert.equal(row.client_label,'Приложение · Windows');
    createAuthSessionStore(db, {now:()=>1000}); assert.equal(store.list(1).length,2);
  } finally { db.close(); }
});
