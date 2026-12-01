'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const tls = require('node:tls');
const fs = require('node:fs');
const path = require('node:path');
const { X509Certificate } = require('node:crypto');
const { evaluateRdpSocket } = require('../src/rdp-certificate-socket');

const cert = fs.readFileSync(path.join(__dirname, 'fixtures/rdp-test-cert.pem'));
const key = fs.readFileSync(path.join(__dirname, 'fixtures/rdp-test-key.pem'));
const now = Date.parse(new X509Certificate(cert).validFrom) + 1000;
test('live TLS peer verification distinguishes self-signed, pin, target change and CA name mismatch', async t => {
  const server = tls.createServer({key, cert}, socket => socket.on('error', () => {}));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const sockets = [];
  t.after(async () => { for (const s of sockets) s.destroy(); await new Promise(resolve => server.close(resolve)); });
  const port = server.address().port;
  const connect = (options = {}) => new Promise((resolve, reject) => {
    const s = tls.connect({host:'127.0.0.1', port, servername:'localhost', rejectUnauthorized:false, ...options}, () => resolve(s));
    sockets.push(s); s.once('error', reject);
  });
  assert.equal(evaluateRdpSocket({socket:{getPeerCertificate() { throw new Error('must not call'); }}, host:'localhost', port, now}).reason, 'socket_unavailable');
  const untrusted = await connect();
  const initial = evaluateRdpSocket({socket:untrusted, host:'localhost', port, now});
  assert.equal(initial.decision, 'confirm'); assert.equal(initial.reason, 'self_signed');
  const pin = {host:'LOCALHOST.', port, fingerprint:initial.fingerprint};
  assert.equal(evaluateRdpSocket({socket:untrusted, host:'localhost', port, pin, now}).reason, 'pinned');
  assert.equal(evaluateRdpSocket({socket:untrusted, host:'localhost', port:port + 1, pin, now}).reason, 'target_changed');
  assert.equal(evaluateRdpSocket({socket:untrusted, host:'localhost', port, pin:{...pin, fingerprint:'AA'.repeat(32)}, now}).reason, 'certificate_changed');
  const trusted = await connect({ca:cert});
  assert.equal(trusted.authorized, true);
  assert.equal(evaluateRdpSocket({socket:trusted, host:'localhost', port, now}).reason, 'trusted_ca');
  assert.equal(evaluateRdpSocket({socket:trusted, host:'wrong.example', port, now}).decision, 'reject');
  untrusted.destroy();
  assert.equal(evaluateRdpSocket({socket:untrusted, host:'localhost', port, now}).reason, 'socket_unavailable');
});
