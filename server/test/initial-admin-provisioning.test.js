'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Isolate each test's SQLite database and never print the provided secret.
function run(t, code) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-provision-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', code], {
    cwd: path.join(__dirname, '../..'), env: { ...process.env, RDP_MANAGER_DATA: dir }, encoding: 'utf8', timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr);
}

test('provisioning enforces policy and stores only a hash, without requiring another password change', t => {
  run(t, `
    const assert = require('node:assert/strict');
    const {db, provisionInitialAdmin} = require('./server/src/db');
    const {passwords} = require('./server/src/password-hasher');
    (async () => {
      await assert.rejects(provisionInitialAdmin('admin123'), {code:'INITIAL_PASSWORD_POLICY'});
      assert.equal(db.prepare('SELECT count(*) n FROM users').get().n, 0);
      const password = 'трудная парольная фраза';
      assert.deepEqual(await provisionInitialAdmin(password), {created:true});
      const user = db.prepare('SELECT * FROM users').get();
      assert.equal(user.username, 'admin'); assert.equal(user.role, 'admin');
      assert.equal(user.must_change_password, 0);
      assert.notEqual(user.password_hash, password);
      assert.equal(await passwords.verify(password, user.password_hash), true);
      assert.deepEqual(await provisionInitialAdmin('another long password'), {created:false});
      assert.equal(await passwords.verify(password, db.prepare('SELECT password_hash FROM users').get().password_hash), true);
      db.close();
    })().catch(e => { console.error(e); process.exitCode=1; });`);
});

test('concurrent setup creates only one account and never replaces it', t => {
  run(t, `
    const assert = require('node:assert/strict');
    const {db, provisionInitialAdmin} = require('./server/src/db');
    const {passwords} = require('./server/src/password-hasher');
    (async () => {
      const candidates = ['first very long password', 'second very long password'];
      const results = await Promise.all(candidates.map(provisionInitialAdmin));
      assert.equal(results.filter(r => r.created).length, 1);
      const rows = db.prepare('SELECT * FROM users').all();
      assert.equal(rows.length, 1);
      assert.equal(await passwords.verify(candidates[results.findIndex(r => r.created)], rows[0].password_hash), true);
      db.close();
    })().catch(e => { console.error(e); process.exitCode=1; });`);
});

test('an existing account of any name prevents initial provisioning', t => {
  run(t, `
    const assert = require('node:assert/strict');
    const {db, provisionInitialAdmin} = require('./server/src/db');
    (async () => {
      db.prepare("INSERT INTO users (username,password_hash,role) VALUES ('existing','untouched','employee')").run();
      assert.deepEqual(await provisionInitialAdmin('admin123'), {created:false});
      assert.deepEqual(db.prepare('SELECT username,password_hash FROM users').all().map(x => ({...x})), [{username:'existing',password_hash:'untouched'}]);
      db.close();
    })().catch(e => { console.error(e); process.exitCode=1; });`);
});

test('multiple processes cannot overwrite the winner of initial provisioning', async t => {
  const { fork } = require('node:child_process');
  const { DatabaseSync } = require('node:sqlite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-provision-race-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const init = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', "require('./server/src/db').db.close()"], {cwd:path.join(__dirname, '../..'), env:{...process.env, RDP_MANAGER_DATA:dir}, encoding:'utf8'});
  assert.equal(init.status, 0, init.stderr);
  const workers = Array.from({length:4}, () => fork(path.join(__dirname, 'fixtures/provision-worker.js'), [], {env:{...process.env, RDP_MANAGER_DATA:dir}, stdio:['ignore','ignore','pipe','ipc']}));
  t.after(() => workers.forEach(w => { if (w.exitCode === null) w.kill(); }));
  await Promise.all(workers.map(w => new Promise((resolve, reject) => { w.once('message', resolve); w.once('error', reject); w.once('exit', code => reject(new Error(`early exit ${code}`))); })));
  const completed = workers.map(w => new Promise((resolve, reject) => { let result; w.on('message', msg => { result = msg.result; }); w.once('error', reject); w.once('exit', code => code === 0 ? resolve(result) : reject(new Error(`exit ${code}`))); }));
  workers.forEach((w, i) => w.send(`unique provisioning password ${i}`));
  const results = await Promise.all(completed);
  assert.equal(results.filter(r => r.created).length, 1);
  const db = new DatabaseSync(path.join(dir, 'rdp-manager.db'));
  try { assert.equal(db.prepare('SELECT COUNT(*) n FROM users').get().n, 1); } finally { db.close(); }
});
