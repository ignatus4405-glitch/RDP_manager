'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');

test('network and HTTP startup warnings respect configured host and TLS', { timeout: 30000 }, async () => {
  for (const config of [
    { host: '0.0.0.0', tls: false, networkWarning: true, httpWarning: true },
    { host: '127.0.0.1', tls: false, networkWarning: false, httpWarning: true },
    { host: '127.0.0.1', tls: true, networkWarning: false, httpWarning: false },
  ]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-network-warning-'));
    const env = { ...process.env, RDP_MANAGER_DATA: dir, RDP_MANAGER_HOST: config.host, RDP_MANAGER_PORT: '0', RDP_MANAGER_ADMIN_PASSWORD: 'warning-check-admin-passphrase' };
    if (config.tls) {
      env.RDP_MANAGER_TLS_CERT = path.join(__dirname, 'fixtures/rdp-test-cert.pem');
      env.RDP_MANAGER_TLS_KEY = path.join(__dirname, 'fixtures/rdp-test-key.pem');
    } else { delete env.RDP_MANAGER_TLS_CERT; delete env.RDP_MANAGER_TLS_KEY; }
    const child = spawn(process.execPath, [path.join(__dirname, '../src/index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', data => { output += data.toString(); });
    child.stderr.on('data', data => { output += data.toString(); });
    try {
      const deadline = Date.now() + 10000;
      while (!output.includes('База данных:')) {
        if (child.exitCode !== null || Date.now() > deadline) throw new Error(`Server did not start: ${output}`);
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      // stdout/stderr arrive independently; allow warnings to be drained.
      await new Promise(resolve => setTimeout(resolve, 500));
      assert.equal(output.includes('сервер слушает сетевой адрес'), config.networkWarning);
      assert.equal(output.includes('прямое HTTP-соединение не шифруется'), config.httpWarning);
    } finally {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill(); await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 5000))]);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});
