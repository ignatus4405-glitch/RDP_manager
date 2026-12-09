'use strict';
// The certificate in fixtures is deliberately test-only and self-signed.
// Some API requests bypass verification; WSS uses explicit CA and hostname checks.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const https = require('node:https');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WebSocket } = require('ws');

function port() { return new Promise((resolve) => { const srv = net.createServer(); srv.listen(0, '127.0.0.1', () => { const n = srv.address().port; srv.close(() => resolve(n)); }); }); }
function request(p, target, method = 'GET', body, token, tls = { rejectUnauthorized: false }) {
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname: '127.0.0.1', port: p, path: target, method, ...tls, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) } }, (res) => {
      let text = ''; res.setEncoding('utf8'); res.on('data', (chunk) => text += chunk); res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(text), headers: res.headers }));
    });
    req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
}
test('server supports TLS and encrypted connection secrets on the HTTPS endpoint', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdpm-tls-')); const p = await port();
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, '../src/index.js')], { env: { ...process.env, RDP_MANAGER_ADMIN_PASSWORD: 'unique-tls-admin-password', RDP_MANAGER_PORT: String(p), RDP_MANAGER_HOST: '127.0.0.1', RDP_MANAGER_DATA: dir, RDP_MANAGER_TLS_CERT: path.join(__dirname, 'fixtures/rdp-test-cert.pem'), RDP_MANAGER_TLS_KEY: path.join(__dirname, 'fixtures/rdp-test-key.pem') }, stdio: 'ignore' });
  t.after(async () => { child.kill('SIGTERM'); await Promise.race([new Promise((resolve) => child.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 5000))]); fs.rmSync(dir, { recursive: true, force: true }); });
  let ready = false;
  for (let i = 0; i < 60; i++) { try { const response = await request(p, '/api/health'); if (response.status === 200) { ready = true; break; } } catch {} await new Promise((resolve) => setTimeout(resolve, 100)); }
  assert.equal(ready, true);
  assert.equal((await request(p, '/api/health')).headers['strict-transport-security'], 'max-age=31536000');
  const login = await request(p, '/api/login', 'POST', { username: 'admin', password: 'unique-tls-admin-password' }); let token = login.data.token;
  assert.equal(login.status, 200);
  const changed = await request(p, '/api/change-password', 'POST', { current_password: 'unique-tls-admin-password', new_password: 'new-password-phrase' }, token);
  assert.equal(changed.status, 200); token = changed.data.token;
  const created = await request(p, '/api/connections', 'POST', { type: 'rdp', name: 'TLS', address: 'example.test' }, token);
  const url = `/api/connections/${created.data.connection.id}/secret`;
  assert.equal((await request(p, url, 'PUT', { password: 'secret over tls' }, token)).status, 200);
  assert.equal((await request(p, url, 'GET', undefined, token)).data.password, 'secret over tls');

  // Trust only the fixture certificate and validate its localhost identity.
  // This establishes the client-to-manager HTTPS/WSS transport, not an RDP session.
  const trusted = { ca: fs.readFileSync(path.join(__dirname, 'fixtures/rdp-test-cert.pem')), servername: 'localhost' };
  assert.equal((await request(p, '/api/health', 'GET', undefined, undefined, trusted)).status, 200);
  await assert.rejects(request(p, '/api/health', 'GET', undefined, undefined, { ...trusted, servername: 'wrong.invalid' }), /altname|hostname|does not match/i);
  const issue = await request(p, '/api/rdp/ticket', 'POST', { connection_id: created.data.connection.id }, token, trusted);
  assert.equal(issue.status, 200);
  const ticket = issue.data.ticket;
  const wsUrl = `wss://127.0.0.1:${p}/ws/rdp?ticket=${encodeURIComponent(ticket)}`;
  await assert.rejects(new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { servername: 'localhost' });
    ws.once('open', () => { ws.terminate(); resolve(); });
    ws.once('error', reject);
  }), /self.signed|unable to verify/i);
  const status = await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, trusted);
    ws.once('open', () => { ws.terminate(); resolve(101); });
    ws.once('unexpected-response', (_request, response) => { response.resume(); resolve(response.statusCode); });
    ws.once('error', reject);
  });
  assert.equal(status, 101, 'WSS upgrade with trusted certificate and issued ticket');
  const replay = await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, trusted);
    ws.once('open', () => { ws.terminate(); resolve(101); });
    ws.once('unexpected-response', (_request, response) => { response.resume(); resolve(response.statusCode); });
    ws.once('error', reject);
  });
  assert.equal(replay, 401, 'WSS ticket must be single use');

});
