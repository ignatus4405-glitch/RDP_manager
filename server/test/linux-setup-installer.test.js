'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.join(__dirname, '../..');

test('Linux installer provisions via a hidden terminal and preserves existing accounts', { skip: process.platform !== 'linux' }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-installer-test-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const source = path.join(dir, 'source'), dest = path.join(dir, 'dest'), bin = path.join(dir, 'bin'), systemd = path.join(dir, 'systemd');
  for (const d of [source, dest, bin, systemd, path.join(source, 'web')]) fs.mkdirSync(d, {recursive:true});
  const executable = (file, content) => { fs.writeFileSync(file, content, {mode:0o755}); };
  executable(path.join(source, 'rdp-manager-server'), `#!/bin/sh\nexec "${process.execPath}" --disable-warning=ExperimentalWarning "${root}/server/src/index.js" "$@"\n`);
  fs.writeFileSync(path.join(source, 'rdp-manager-server.service'), 'test');
  executable(path.join(bin, 'id'), '#!/bin/sh\nif [ "$1" = "-u" ]; then echo 0; fi\nexit 0\n');
  executable(path.join(bin, 'runuser'), '#!/bin/sh\nshift 3\nexec "$@"\n');
  executable(path.join(bin, 'chown'), '#!/bin/sh\nexit 0\n');
  executable(path.join(bin, 'systemctl'), '#!/bin/sh\nif [ "$1" = show ]; then echo not-found; fi\nexit 0\n');
  let script = fs.readFileSync(path.join(root, 'server/installer/linux/install.sh'), 'utf8');
  script = script.replace('DEST=/opt/rdp-manager-server', `DEST='${dest}'`).replace('/etc/systemd/system/rdp-manager-server.service', `${systemd}/rdp-manager-server.service`);
  const install = path.join(source, 'install.sh'); executable(install, script);
  const env = {...process.env, PATH:`${bin}:${process.env.PATH}`};
  const noTty = spawnSync('bash', [install], {env, input:'', encoding:'utf8', timeout:15000});
  assert.notEqual(noTty.status, 0);
  assert.match(noTty.stderr, /интерактивный терминал/);
  const python = `
import os, pty, subprocess, select, time, sys
master, slave = pty.openpty()
p = subprocess.Popen(['bash', sys.argv[1]], stdin=slave, stdout=slave, stderr=slave, env=os.environ)
os.close(slave)
responses = [b'admin123\\n', b'admin123\\n', b'First unique secure phrase\\n', b'First unique secure phrase\\n']
buf = b''; pending = b''; deadline = time.time()+30
while time.time() < deadline and p.poll() is None:
    ready, _, _ = select.select([master], [], [], 0.1)
    if ready:
        try: data = os.read(master, 65536)
        except OSError: break
        buf += data; pending += data
        if responses and b': ' in pending:
            os.write(master, responses.pop(0)); pending = b''
# PTY can report EIO as soon as the slave closes, before the child has been
# reaped. Wait for its actual exit instead of killing a successful installer.
if p.poll() is None:
    try: p.wait(timeout=5)
    except subprocess.TimeoutExpired: p.kill(); p.wait(); sys.exit(8)
try:
    while select.select([master], [], [], 0)[0]: buf += os.read(master, 65536)
except OSError: pass
os.close(master)
if responses: sys.exit(9)
if b'admin123' in buf or b'First unique secure phrase' in buf: sys.exit(10)
sys.exit(p.returncode)
`;
  const first = spawnSync('python3', ['-c', python, install], {env, encoding:'utf8', timeout:35000});
  assert.equal(first.status, 0, `installer: ${first.status} ${first.stdout} ${first.stderr}`);
  const second = spawnSync('bash', [install], {env, input:'', encoding:'utf8', timeout:15000});
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /already_initialized/);
});

test('headless Linux setup consumes an explicitly requested stdin secret and fails closed', { skip: process.platform !== 'linux' }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-headless-setup-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const source = path.join(dir, 'source'), dest = path.join(dir, 'dest'), bin = path.join(dir, 'bin'), systemd = path.join(dir, 'systemd');
  for (const d of [source, dest, bin, systemd, path.join(source, 'web')]) fs.mkdirSync(d, {recursive:true});
  const executable = (file, content) => fs.writeFileSync(file, content, {mode:0o755});
  executable(path.join(source, 'rdp-manager-server'), `#!/bin/sh\nexec "${process.execPath}" --disable-warning=ExperimentalWarning "${root}/server/src/index.js" "$@"\n`);
  fs.writeFileSync(path.join(source, 'rdp-manager-server.service'), 'test');
  executable(path.join(bin, 'id'), '#!/bin/sh\nif [ "$1" = "-u" ]; then echo 0; fi\nexit 0\n');
  executable(path.join(bin, 'runuser'), '#!/bin/sh\nshift 3\nexec "$@"\n');
  executable(path.join(bin, 'chown'), '#!/bin/sh\nexit 0\n');
  executable(path.join(bin, 'systemctl'), '#!/bin/sh\nif [ "$1" = show ]; then echo "${TEST_UNIT_STATE:-not-found}"; exit "${TEST_SHOW_EXIT:-0}"; fi\nprintf "%s\\n" "$*" >> "$TEST_SYSTEMCTL_LOG"\nif [ "$1" = stop ]; then exit "${TEST_STOP_EXIT:-0}"; fi\n');
  let script = fs.readFileSync(path.join(root, 'server/installer/linux/install.sh'), 'utf8');
  script = script.replace('DEST=/opt/rdp-manager-server', `DEST='${dest}'`).replace('/etc/systemd/system/rdp-manager-server.service', `${systemd}/rdp-manager-server.service`);
  const install = path.join(source, 'install.sh'); executable(install, script);
  const log = path.join(dir, 'systemctl.log');
  const env = {...process.env, PATH:`${bin}:${process.env.PATH}`, TEST_SYSTEMCTL_LOG:log};
  const run = (args, password, extra = {}) => spawnSync('bash', [install, ...args], {env:{...env, ...extra}, input:Buffer.from(password, 'utf8'), encoding:'utf8', timeout:15000});
  assert.notEqual(run(['--unknown'], '').status, 0);
  const weak = run(['--initial-password-stdin'], 'admin123');
  assert.notEqual(weak.status, 0); assert.ok(!weak.stdout.includes('admin123')); assert.ok(!weak.stderr.includes('admin123'));
  assert.equal(fs.existsSync(log), false, 'service must not start after invalid input');
  const password = 'Длинная фраза для headless';
  const first = run(['--initial-password-stdin'], password);
  assert.equal(first.status, 0, first.stderr); assert.ok(!first.stdout.includes(password)); assert.ok(!first.stderr.includes(password));
  assert.match(fs.readFileSync(log, 'utf8'), /enable --now rdp-manager-server/);
  const second = run(['--initial-password-stdin'], 'другой надёжный пароль');
  assert.equal(second.status, 0, second.stderr); assert.match(second.stdout, /already_initialized/);
  const installedExe = path.join(dest, 'rdp-manager-server');
  const installedBefore = fs.readFileSync(installedExe, 'utf8');
  // Never replace the binary or start the service if stopping it fails.
  const refused = run(['--initial-password-stdin'], '', {TEST_UNIT_STATE:'loaded', TEST_STOP_EXIT:'1'});
  assert.notEqual(refused.status, 0);
  assert.equal(fs.readFileSync(installedExe, 'utf8'), installedBefore);
  assert.match(fs.readFileSync(log, 'utf8'), /stop rdp-manager-server\.service/);
  const cannotInspect = run(['--initial-password-stdin'], '', {TEST_SHOW_EXIT:'1'});
  assert.notEqual(cannotInspect.status, 0);
  assert.equal(fs.readFileSync(installedExe, 'utf8'), installedBefore);
  const upgrade = run(['--initial-password-stdin'], 'unused', {TEST_UNIT_STATE:'loaded'});
  assert.equal(upgrade.status, 0, upgrade.stderr); assert.match(upgrade.stdout, /already_initialized/);
  const { DatabaseSync } = require('node:sqlite');
  const { passwords } = require('../src/password-hasher');
  const db = new DatabaseSync(path.join(dest, 'data', 'rdp-manager.db'));
  try {
    const users = db.prepare('SELECT username,password_hash FROM users').all();
    assert.equal(users.length, 1); assert.equal(users[0].username, 'admin');
    assert.equal(await passwords.verify(password, users[0].password_hash), true);
    assert.equal(await passwords.verify('другой надёжный пароль', users[0].password_hash), false);
  } finally { db.close(); }
});
