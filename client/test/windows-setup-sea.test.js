'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('Windows setup script rejects silent new install and accepts a provisioned SEA database', {
  skip: process.platform !== 'win32' || !process.env.RDP_TEST_SERVER_EXE,
}, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-windows-setup-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const server = path.join(dir, 'server'); fs.mkdirSync(server);
  const exe = path.join(server, 'rdp-manager-server.exe');
  fs.copyFileSync(process.env.RDP_TEST_SERVER_EXE, exe);
  const data = path.join(dir, 'data');
  const script = path.join(__dirname, '../installer/initial-server-setup.ps1');
  const env = {...process.env, RDP_INSTALL_DIR:dir, RDP_INSTALL_DATA:data, RDP_SETUP_SILENT:'1'};
  delete env.RDP_MANAGER_ADMIN_PASSWORD;
  const runScript = () => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {env, encoding:'utf8', timeout:30000});
  const first = runScript();
  assert.notEqual(first.status, 0, first.stdout + first.stderr);
  const secret = 'Initial secure phrase в тесте';
  const create = spawnSync(exe, ['--initial-setup-raw'], {env:{...env, RDP_MANAGER_DATA:data}, input:Buffer.from(secret, 'utf8'), encoding:'utf8', timeout:30000});
  assert.equal(create.status, 0, create.stdout + create.stderr);
  assert.equal(JSON.parse(create.stdout).status, 'created');
  assert.ok(!create.stdout.includes(secret)); assert.ok(!create.stderr.includes(secret));
  const second = runScript();
  assert.equal(second.status, 0, second.stdout + second.stderr);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(data, 'rdp-manager.db'));
  try {
    const rows = db.prepare('SELECT username, must_change_password FROM users').all();
    assert.equal(rows.length, 1); assert.equal(rows[0].username, 'admin'); assert.equal(rows[0].must_change_password, 0);
  } finally { db.close(); }
});

test('Windows setup bridge sends UTF-8 passwords to SEA over stdin and preserves the first account', {
  skip: process.platform !== 'win32' || !process.env.RDP_TEST_SERVER_EXE,
}, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-windows-bridge-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const server = path.join(dir, 'server'); fs.mkdirSync(server);
  fs.copyFileSync(process.env.RDP_TEST_SERVER_EXE, path.join(server, 'rdp-manager-server.exe'));
  const data = path.join(dir, 'data');
  const env = {...process.env, RDP_INSTALL_DIR:dir, RDP_INSTALL_DATA:data,
    RDP_SETUP_BRIDGE:path.join(__dirname, '../installer/setup-process.ps1')};
  delete env.RDP_MANAGER_ADMIN_PASSWORD;
  // Password is supplied only on stdin, not in argv or the environment.
  const code = `[Console]::InputEncoding = [System.Text.Encoding]::UTF8; . $env:RDP_SETUP_BRIDGE; $exe = Join-Path $env:RDP_INSTALL_DIR 'server\\rdp-manager-server.exe'; $secret = [Console]::In.ReadToEnd(); $result = Invoke-Setup '--initial-setup-raw' $secret; [Console]::Out.WriteLine($result)`;
  function bridge(password) {
    return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', code], {
      env, input:Buffer.from(password, 'utf8'), encoding:'utf8', timeout:30000,
    });
  }
  const weak = bridge('admin123');
  assert.equal(weak.status, 0, weak.stderr); assert.equal(weak.stdout.trim(), '3');
  const password = 'Пароль для мастера 123!';
  const first = bridge(password);
  assert.equal(first.status, 0, first.stderr); assert.equal(first.stdout.trim(), '0');
  assert.ok(!first.stdout.includes(password)); assert.ok(!first.stderr.includes(password));
  const second = bridge('Другой надёжный пароль 456!');
  assert.equal(second.status, 0, second.stderr); assert.equal(second.stdout.trim(), '0');
  const { DatabaseSync } = require('node:sqlite');
  const { passwords } = require('../../server/src/password-hasher');
  const db = new DatabaseSync(path.join(data, 'rdp-manager.db'));
  try {
    const users = db.prepare('SELECT username, password_hash FROM users').all();
    assert.equal(users.length, 1); assert.equal(users[0].username, 'admin');
    assert.equal(await passwords.verify(password, users[0].password_hash), true);
    assert.equal(await passwords.verify('Другой надёжный пароль 456!', users[0].password_hash), false);
  } finally { db.close(); }
});
