'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createConnectionSecrets, secureSecretTransport } = require('../src/connection-secrets');

test('connection passwords are encrypted, authenticated, isolated and fail closed when the key is lost', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdpm-secrets-'));
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE connection_secrets (connection_id INTEGER PRIMARY KEY, iv BLOB NOT NULL, ciphertext BLOB NOT NULL, tag BLOB NOT NULL)');
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const vault = createConnectionSecrets({ db, dataDir: dir });
  const password = 'пароль и пробелы !'; vault.save(1, password);
  const row = db.prepare('SELECT * FROM connection_secrets WHERE connection_id = 1').get();
  assert.equal(Buffer.from(row.ciphertext).includes(Buffer.from(password)), false);
  assert.equal(vault.read(1), password);
  vault.save(1, password);
  assert.notDeepEqual(Buffer.from(db.prepare('SELECT iv FROM connection_secrets WHERE connection_id=1').get().iv), Buffer.from(row.iv));
  db.prepare('INSERT INTO connection_secrets VALUES (2, ?, ?, ?)').run(row.iv, row.ciphertext, row.tag);
  assert.throws(() => vault.read(2)); // AAD prevents moving ciphertext to another connection
  db.prepare('UPDATE connection_secrets SET ciphertext = ? WHERE connection_id = 1').run(Buffer.from('tampered'));
  assert.throws(() => vault.read(1));
  fs.unlinkSync(path.join(dir, 'connection-secrets.key'));
  assert.throws(() => vault.save(3, 'other'), /резервной копии/);
  assert.equal(fs.existsSync(path.join(dir, 'connection-secrets.key')), false);
  vault.remove(1); vault.remove(2); assert.equal(vault.read(1), null);
});

test('credential endpoints accept TLS or direct loopback only, not forwarded HTTP', () => {
  const req = (ip, host, headers = {}, encrypted = false) => ({ socket: { remoteAddress: ip, encrypted }, headers: { host, ...headers } });
  assert.equal(secureSecretTransport(req('192.0.2.2', 'server:8720', {}, true)), true);
  assert.equal(secureSecretTransport(req('127.0.0.1', '127.0.0.1:8720')), true);
  assert.equal(secureSecretTransport(req('::1', '[::1]:8720')), true);
  assert.equal(secureSecretTransport(req('192.0.2.2', 'server:8720')), false);
  assert.equal(secureSecretTransport(req('127.0.0.1', 'server:8720')), false);
  assert.equal(secureSecretTransport(req('127.0.0.1', 'localhost:8720', { 'x-forwarded-proto': 'https' })), false);
});

test('concurrent secret-key creators encrypt using the same complete key', async (t) => {
  const { fork } = require('node:child_process');
  const crypto = require('node:crypto');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-connection-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const children = Array.from({ length: 6 }, () => fork(path.join(__dirname, 'fixtures/connection-key-worker.js'), [dir], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }));
  t.after(() => { for (const child of children) if (child.exitCode === null) child.kill(); });
  const results = children.map((child) => new Promise((resolve, reject) => {
    let value;
    child.on('message', (msg) => { if (msg !== 'ready') value = msg; });
    child.once('error', reject); child.once('exit', (code) => code === 0 && value ? resolve(value) : reject(new Error(`worker exited ${code}`)));
  }));
  await Promise.all(children.map((child) => new Promise((resolve, reject) => { child.once('message', resolve); child.once('error', reject); })));
  for (const child of children) child.send('go');
  const values = await Promise.all(results); const key = fs.readFileSync(path.join(dir, 'connection-secrets.key'));
  assert.equal(key.length, 32);
  for (const value of values) {
    assert.equal(value.error, undefined); assert.equal(value.key, key.toString('base64'));
    const dec = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(value.record.iv, 'base64'));
    dec.setAAD(Buffer.from('rdp-manager:connection-secret:v1:1')); dec.setAuthTag(Buffer.from(value.record.tag, 'base64'));
    assert.equal(Buffer.concat([dec.update(Buffer.from(value.record.ciphertext, 'base64')), dec.final()]).toString(), 'shared-test-password');
  }
  assert.deepEqual(fs.readdirSync(dir), ['connection-secrets.key']);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'connection-secrets.key')).mode & 0o777, 0o600);
});

test('a key created by another process during the missing-key check is reused', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-connection-race-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = Buffer.alloc(32, 7);
  let saved = false;
  const db = { prepare(sql) { return sql.startsWith('SELECT 1') ? { get() { fs.writeFileSync(path.join(dir, 'connection-secrets.key'), key); return { found: 1 }; } } : { run() { saved = true; } }; } };
  createConnectionSecrets({ db, dataDir: dir }).save(1, 'password');
  assert.equal(saved, true); assert.deepEqual(fs.readFileSync(path.join(dir, 'connection-secrets.key')), key);
});

test('invalid existing connection key is rejected without overwriting it', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-connection-corrupt-'));
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE connection_secrets (connection_id INTEGER PRIMARY KEY, iv BLOB, ciphertext BLOB, tag BLOB)');
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const keyPath = path.join(dir, 'connection-secrets.key'); const corrupt = Buffer.alloc(31, 8);
  fs.writeFileSync(keyPath, corrupt);
  assert.throws(() => createConnectionSecrets({ db, dataDir: dir }).save(1, 'password'), /Повреждён/);
  assert.deepEqual(fs.readFileSync(keyPath), corrupt);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM connection_secrets').get().n, 0);
});
