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
