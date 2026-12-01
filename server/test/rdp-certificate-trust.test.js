'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createRdpCertificatePins } = require('../src/rdp-certificate-pins');
const { createCertificateConfirmations } = require('../src/rdp-certificate-confirmations');
const { createRdpCertificateTrust } = require('../src/rdp-certificate-trust');

test('trust flow binds approval to observed peer and rejects stale, changed or untrusted state', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec('PRAGMA foreign_keys=ON; CREATE TABLE users(id INTEGER PRIMARY KEY); CREATE TABLE connections(id INTEGER PRIMARY KEY); INSERT INTO users VALUES(1),(2); INSERT INTO connections VALUES(1)');
  const pins = createRdpCertificatePins(db), confirmations = createCertificateConfirmations();
  const fp = value => value.repeat(32).match(/../g).join(':');
  let seen = 'AA'; let state = 'self';
  const evaluate = ({pin, host, port}) => {
    if (state === 'invalid') return {decision:'reject', reason:'untrusted_certificate', fingerprint:fp(seen)};
    if (pin && (pin.host !== host || pin.port !== port)) return {decision:'reject', reason:'target_changed'};
    if (pin && pin.fingerprint !== fp(seen)) return {decision:'reject', reason:'certificate_changed'};
    return {decision:pin || state === 'ca' ? 'accept' : 'confirm', reason:pin ? 'pinned' : state === 'ca' ? 'trusted_ca' : 'self_signed', fingerprint:fp(seen)};
  };
  const trust = createRdpCertificateTrust({pins, confirmations, evaluate});
  const context = {userId:1, tokenVersion:0, connectionId:1, host:'EXAMPLE.test.', port:3389, ip:'127.0.0.1'};
  let review = trust.inspect({...context, socket:{}});
  assert.equal(review.decision, 'confirm'); assert.equal(review.fingerprint, fp('AA'));
  assert.equal(trust.confirm({...context, challenge:review.challenge, port:3390}).reason, 'target_changed');
  assert.equal(trust.confirm({...context, challenge:review.challenge}).reason, 'challenge_invalid');
  review = trust.inspect({...context, socket:{}});
  assert.equal(trust.confirm({...context, challenge:review.challenge, tokenVersion:1}).reason, 'challenge_invalid');
  review = trust.inspect({...context, socket:{}});
  assert.equal(trust.confirm({...context, challenge:review.challenge}).ok, true);
  assert.equal(trust.inspect({...context, socket:{}}).reason, 'pinned');
  seen = 'BB'; state = 'ca';
  review = trust.inspect({...context, socket:{}});
  assert.equal(review.decision, 'confirm'); assert.equal(review.reason, 'certificate_changed');
  assert.equal(review.previousFingerprint, fp('AA'));
  const stale = trust.inspect({...context, socket:{}});
  assert.equal(trust.confirm({...context, challenge:review.challenge}).ok, true);
  assert.equal(trust.confirm({...context, challenge:stale.challenge}).reason, 'pin_changed');
  assert.equal(trust.inspect({...context, socket:{}}).reason, 'pinned');
  seen = 'CC'; state = 'invalid';
  assert.equal(trust.inspect({...context, socket:{}}).decision, 'reject');
  assert.equal(pins.lookup(1,1).fingerprint, fp('BB'));
});

test('trust flow checks real TLS peer again after approval before any relay', async t => {
  const tls = require('node:tls'), fs = require('node:fs'), path = require('node:path');
  const { X509Certificate } = require('node:crypto');
  const { evaluateRdpSocket } = require('../src/rdp-certificate-socket');
  const cert = fs.readFileSync(path.join(__dirname, 'fixtures/rdp-test-cert.pem'));
  const key = fs.readFileSync(path.join(__dirname, 'fixtures/rdp-test-key.pem'));
  const now = Date.parse(new X509Certificate(cert).validFrom) + 1000;
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON; CREATE TABLE users(id INTEGER PRIMARY KEY); CREATE TABLE connections(id INTEGER PRIMARY KEY); INSERT INTO users VALUES(1); INSERT INTO connections VALUES(1)');
  const server = tls.createServer({key, cert}, socket => socket.on('error', () => {}));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const sockets = [];
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); db.close(); });
  const port = server.address().port;
  const connect = () => new Promise((resolve, reject) => {
    const socket = tls.connect({host:'127.0.0.1', port, servername:'localhost', rejectUnauthorized:false}, () => resolve(socket));
    socket.once('error', reject); sockets.push(socket);
  });
  const trust = createRdpCertificateTrust({pins:createRdpCertificatePins(db), confirmations:createCertificateConfirmations(), evaluate:args => evaluateRdpSocket({...args, now})});
  const context = {userId:1, tokenVersion:0, connectionId:1, host:'localhost', port, ip:'127.0.0.1'};
  const first = await connect();
  const review = trust.inspect({...context, socket:first});
  assert.equal(review.decision, 'confirm'); first.destroy();
  assert.equal(trust.confirm({...context, challenge:review.challenge}).ok, true);
  const actual = await connect();
  assert.equal(trust.inspect({...context, socket:actual}).reason, 'pinned');
  // The same saved pin must never authorize a different destination.
  assert.equal(trust.inspect({...context, host:'different.test', socket:actual}).decision, 'confirm');
});
