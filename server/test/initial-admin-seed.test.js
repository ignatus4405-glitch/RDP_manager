'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function inspect(dataDir, password) {
  const env = { ...process.env, RDP_MANAGER_DATA: dataDir, RDP_MANAGER_SECRET: 'seed-test-token-secret' };
  if (password === undefined) delete env.RDP_MANAGER_ADMIN_PASSWORD;
  else env.RDP_MANAGER_ADMIN_PASSWORD = password;
  const code = `const {db, seedDefaultAdmin}=require('./server/src/db');
    const {passwords}=require('./server/src/password-hasher');
    (async () => { const seededAdmin=await seedDefaultAdmin();
    const user=db.prepare('SELECT password_hash FROM users WHERE username=?').get('admin');
    console.log(JSON.stringify({ seededAdmin, correct: await passwords.verify(process.env.CHECK_PASSWORD, user.password_hash), count: db.prepare('SELECT count(*) AS n FROM users').get().n })); db.close(); })().catch(err => { console.error(err); process.exitCode=1; });`;
  env.CHECK_PASSWORD = password || 'admin123';
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', code], { cwd: path.join(__dirname, '../..'), env, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stdout.includes(env.CHECK_PASSWORD));
  return JSON.parse(result.stdout.trim());
}

test('admin seeding never exports the initial password and preserves existing accounts', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-seed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = inspect(dir, 'private-admin-password');
  assert.deepEqual(first.seededAdmin, { username: 'admin' });
  assert.equal(first.correct, true);
  const restarted = inspect(dir, 'different-password');
  assert.equal(restarted.seededAdmin, null); assert.equal(restarted.correct, false); assert.equal(restarted.count, 1);
  assert.equal(inspect(dir, 'private-admin-password').correct, true);
});

test('new server requires a strong initial password and never starts with the known default', (t) => {
  for (const candidate of [undefined, 'admin123', 'short']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-seed-missing-'));
    t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
    const env = { ...process.env, RDP_MANAGER_DATA:dir, RDP_MANAGER_HOST:'127.0.0.1', RDP_MANAGER_PORT:'0' };
    if (candidate === undefined) delete env.RDP_MANAGER_ADMIN_PASSWORD;
    else env.RDP_MANAGER_ADMIN_PASSWORD = candidate;
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/src/index.js'], {cwd:path.join(__dirname, '../..'), env, encoding:'utf8', timeout:10000});
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /первоначальную настройку|мастер установки/);
    assert.doesNotMatch(result.stdout, /API:/);
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(dir, 'rdp-manager.db'));
    try { assert.equal(db.prepare('SELECT COUNT(*) n FROM users').get().n, 0); } finally { db.close(); }
  }
});

test('parallel processes create just one admin without overwriting the winner', async (t) => {
  const { fork } = require('node:child_process');
  const { DatabaseSync } = require('node:sqlite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-seed-race-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Initialize schema first so this tests the asynchronous seed race itself.
  const init = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', "require('./server/src/db').db.close()"], { cwd: path.join(__dirname, '../..'), env: { ...process.env, RDP_MANAGER_DATA: dir }, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  const workers = Array.from({ length: 6 }, (_, i) => fork(path.join(__dirname, 'fixtures/seed-worker.js'), [], { env: { ...process.env, RDP_MANAGER_DATA: dir, RDP_MANAGER_ADMIN_PASSWORD: `secure-race-password-${i}` }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }));
  t.after(() => workers.forEach(worker => { if (worker.exitCode === null) worker.kill(); }));
  const ready = workers.map(worker => new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); worker.once('exit', code => reject(new Error(`worker exited before ready: ${code}`))); }));
  await Promise.all(ready);
  const results = workers.map(worker => new Promise((resolve, reject) => { let result; worker.on('message', message => { result = message.result; }); worker.once('error', reject); worker.once('exit', code => code === 0 ? resolve(result) : reject(new Error(`worker exited: ${code}`))); }));
  workers.forEach(worker => worker.send('go'));
  const values = await Promise.all(results);
  assert.equal(values.filter(Boolean).length, 1);
  const db = new DatabaseSync(path.join(dir, 'rdp-manager.db'));
  try { assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1); }
  finally { db.close(); }
});

test('server does not start listening if initial admin hashing fails', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-seed-failure-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const code = `require('./server/src/password-hasher').passwords.hash=async()=>{ throw new Error('private failure'); }; require('./server/src/index');`;
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', code], { cwd: path.join(__dirname, '../..'), env: { ...process.env, RDP_MANAGER_DATA: dir, RDP_MANAGER_PORT: '0', RDP_MANAGER_HOST: '127.0.0.1', RDP_MANAGER_ADMIN_PASSWORD: 'hash-failure-test-passphrase' }, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 1); assert.match(result.stderr, /Не удалось инициализировать сервер/);
  assert.doesNotMatch(result.stderr, /private failure/); assert.doesNotMatch(result.stdout, /API:/);
});

test('existing legacy admin account remains unchanged without setup credentials', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-seed-existing-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const env = {...process.env, RDP_MANAGER_DATA:dir}; delete env.RDP_MANAGER_ADMIN_PASSWORD;
  const code = `const assert=require('node:assert/strict'); const {db,seedDefaultAdmin}=require('./server/src/db'); const {passwords}=require('./server/src/password-hasher'); (async()=>{ const hash=await passwords.hash('admin123'); db.prepare("INSERT INTO users(username,password_hash,role) VALUES('admin',?,'admin')").run(hash); assert.equal(await seedDefaultAdmin(),null); assert.equal(db.prepare('SELECT password_hash FROM users').get().password_hash,hash); assert.equal(await passwords.verify('admin123',hash),true); db.close(); })().catch(()=>process.exitCode=1);`;
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', code], {cwd:path.join(__dirname, '../..'), env, encoding:'utf8', timeout:10000});
  assert.equal(result.status, 0, result.stderr);
});
