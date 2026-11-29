'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');
const { createTokenSecretProvider } = require('../src/token-secret');

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-token-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('token key is cached; rotation requires a new provider; old keys and overrides work', (t) => {
  const dir = directory(t); const keyPath = path.join(dir, 'secret.key');
  fs.writeFileSync(keyPath, 'legacy-key');
  const get = createTokenSecretProvider({ dataDir: dir, env: {} });
  assert.equal(get(), 'legacy-key'); fs.writeFileSync(keyPath, 'rotated-key');
  assert.equal(get(), 'legacy-key');
  assert.equal(createTokenSecretProvider({ dataDir: dir, env: {} })(), 'rotated-key');
  const env = { RDP_MANAGER_SECRET: 'external-key' };
  const fromEnv = createTokenSecretProvider({ dataDir: dir, env });
  assert.equal(fromEnv(), 'external-key'); env.RDP_MANAGER_SECRET = 'changed-key'; assert.equal(fromEnv(), 'external-key');
});

test('empty existing key fails closed and is not overwritten', (t) => {
  const dir = directory(t); const key = path.join(dir, 'secret.key'); fs.writeFileSync(key, '');
  assert.throws(() => createTokenSecretProvider({ dataDir: dir, env: {} })(), /пуст/);
  assert.equal(fs.readFileSync(key, 'utf8'), '');
});

test('write or hard-link failure does not publish a key or leave a temporary file', (t) => {
  const dir = directory(t); const originalWrite = fs.writeFileSync; const originalLink = fs.linkSync;
  try {
    fs.writeFileSync = (fd, data, ...args) => { if (typeof fd === 'number') { originalWrite(fd, 'partial'); throw new Error('write failed'); } return originalWrite(fd, data, ...args); };
    assert.throws(() => createTokenSecretProvider({ dataDir: dir, env: {} })(), /write failed/);
    assert.deepEqual(fs.readdirSync(dir), []);
    fs.writeFileSync = originalWrite;
    fs.linkSync = () => { throw Object.assign(new Error('link unsupported'), { code: 'EOPNOTSUPP' }); };
    assert.throws(() => createTokenSecretProvider({ dataDir: dir, env: {} })(), /link unsupported/);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally { fs.writeFileSync = originalWrite; fs.linkSync = originalLink; }
});

test('concurrent processes publish one complete token key without replacement', async (t) => {
  const dir = directory(t);
  const worker = path.join(__dirname, 'fixtures/token-secret-worker.js');
  const children = Array.from({ length: 6 }, () => fork(worker, [dir], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }));
  t.after(() => { for (const child of children) if (child.exitCode === null) child.kill(); });
  const results = children.map((child) => new Promise((resolve, reject) => {
    let value;
    child.on('message', (message) => { if (message === 'ready') return; value = message; });
    child.once('error', reject);
    child.once('exit', (code) => code === 0 && value ? resolve(value) : reject(new Error(`worker exited ${code}`)));
  }));
  await Promise.all(children.map((child) => new Promise((resolve, reject) => { child.once('message', resolve); child.once('error', reject); })));
  for (const child of children) child.send('go');
  const keys = (await Promise.all(results)).map((result) => { assert.equal(result.error, undefined); return result.value; });
  assert.ok(keys.every((key) => key === keys[0])); assert.match(keys[0], /^[a-f0-9]{96}$/);
  assert.equal(fs.readFileSync(path.join(dir, 'secret.key'), 'utf8'), keys[0]);
  assert.deepEqual(fs.readdirSync(dir), ['secret.key']);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'secret.key')).mode & 0o777, 0o600);
});
