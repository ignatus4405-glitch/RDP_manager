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
  for (const name of ['chown', 'systemctl']) executable(path.join(bin, name), '#!/bin/sh\nexit 0\n');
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
