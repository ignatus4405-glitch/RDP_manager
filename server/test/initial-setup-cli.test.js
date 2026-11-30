'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const ROOT = path.join(__dirname, '../..');
function invoke(dir, input) {
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/src/index.js', '--initial-setup'], {
    cwd: ROOT, env: { ...process.env, RDP_MANAGER_DATA: dir, RDP_MANAGER_HOST: '127.0.0.1', RDP_MANAGER_PORT: '0' },
    input, encoding: 'utf8', timeout: 15000,
  });
}
test('local setup accepts password via stdin, does not start server and preserves existing account', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-setup-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const secret = 'A unique password for initial setup';
  const a = invoke(dir, JSON.stringify({password: secret}));
  assert.equal(a.status, 0, a.stderr); assert.deepEqual(JSON.parse(a.stdout), {status:'created'});
  assert.ok(!a.stdout.includes(secret)); assert.ok(!a.stderr.includes(secret));
  const b = invoke(dir, JSON.stringify({password: 'Another long secure password'}));
  assert.equal(b.status, 0, b.stderr); assert.deepEqual(JSON.parse(b.stdout), {status:'already_initialized'});
});
test('malformed, oversized and weak input fail without exposing data', t => {
  for (const input of ['not-json', JSON.stringify({password:'admin123'}), JSON.stringify({password:'x'.repeat(9000)})]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-setup-invalid-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const result = invoke(dir, input);
    assert.equal(result.status, 1, result.stderr); assert.equal(JSON.parse(result.stdout).status, 'error');
    assert.ok(!result.stdout.includes(input)); assert.ok(!result.stderr.includes(input));
  }
});

test('status and raw stdin setup support installers without putting the password in arguments', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-setup-raw-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const run = (arg, input = '') => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/src/index.js', arg], {
    cwd: ROOT, env: { ...process.env, RDP_MANAGER_DATA:dir }, input, encoding:'utf8', timeout:15000,
  });
  const status = run('--initial-setup-status');
  assert.equal(status.status, 2, status.stderr); assert.equal(JSON.parse(status.stdout).status, 'needs_setup');
  const weak = run('--initial-setup-raw', 'admin123');
  assert.equal(weak.status, 3); assert.equal(JSON.parse(weak.stdout).code, 'INITIAL_PASSWORD_POLICY');
  const secret = 'Надёжная парольная фраза';
  const result = run('--initial-setup-raw', secret);
  assert.equal(result.status, 0, result.stderr); assert.equal(JSON.parse(result.stdout).status, 'created');
  assert.ok(!result.stdout.includes(secret)); assert.ok(!result.stderr.includes(secret));
  const after = run('--initial-setup-status');
  assert.equal(after.status, 0); assert.equal(JSON.parse(after.stdout).status, 'already_initialized');
});

test('a provisioned administrator can log in after the server starts', async t => {
  const { spawn } = require('node:child_process');
  const net = require('node:net');
  const { once } = require('node:events');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-setup-login-'));
  let child, closed;
  t.after(async () => {
    if (child) { if (child.exitCode === null) child.kill(); await closed; }
    fs.rmSync(dir, {recursive:true, force:true});
  });
  const password = 'Сложная фраза для настройки';
  const setup = invoke(dir, JSON.stringify({password}));
  assert.equal(setup.status, 0, setup.stderr);
  const listener = net.createServer(); listener.listen(0, '127.0.0.1'); await once(listener, 'listening');
  const port = listener.address().port; await new Promise(resolve => listener.close(resolve));
  const env = {...process.env, RDP_MANAGER_DATA:dir, RDP_MANAGER_HOST:'127.0.0.1', RDP_MANAGER_PORT:String(port)};
  delete env.RDP_MANAGER_ADMIN_PASSWORD;
  child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/src/index.js'], {cwd:ROOT, env, stdio:['ignore','pipe','pipe']});
  let log = ''; child.stdout.on('data', data => { log += data; }); child.stderr.on('data', data => { log += data; });
  closed = new Promise(resolve => child.once('close', resolve));
  const base = `http://127.0.0.1:${port}`;
  let response;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) break;
    try { response = await fetch(`${base}/api/health`); if (response.ok) break; } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(response?.ok, 'server did not start');
  const login = await fetch(`${base}/api/login`, {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({username:'admin', password})});
  assert.equal(login.status, 200);
  const result = await login.json();
  assert.equal(result.user.role, 'admin'); assert.equal(result.user.must_change_password, false);
  const users = await fetch(`${base}/api/users`, {headers:{authorization:`Bearer ${result.token}`}});
  assert.equal(users.status, 200);
  assert.ok(!log.includes(password));
});
