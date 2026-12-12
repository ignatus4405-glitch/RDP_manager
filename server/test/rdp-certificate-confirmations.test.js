'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCertificateConfirmations } = require('../src/rdp-certificate-confirmations');

test('confirmation challenges expire, are single-use and bind user, token version, connection and peer', () => {
  let time = 100;
  const store = createCertificateConfirmations({ now: () => time, ttl: 1000, capacity: 2 });
  const base = {userId:1, tokenVersion:2, connectionId:3, host:'srv.test', port:3389, fingerprint:'ab'.repeat(32), previous:null, ip:'127.0.0.1'};
  const binding = {userId:1, tokenVersion:2, connectionId:3, ip:'127.0.0.1'};
  const a = store.issue(base), b = store.issue(base);
  assert.notEqual(a, b); assert.equal(store.issue(base), null);
  assert.equal(store.consume(a, {...binding, tokenVersion:3}), null);
  assert.equal(store.consume(a, binding), null);
  const approval = store.consume(b, binding);
  assert.equal(approval.fingerprint, 'AB:'.repeat(31)+'AB');
  assert.equal(approval.host, 'srv.test'); assert.equal(approval.previous, null);
  assert.equal(store.consume(b, binding), null);
  const c = store.issue(base); time += 1000;
  assert.equal(store.consume(c, binding), null);
  const d = store.issue(base);
  assert.equal(store.consume(d, {...binding, ip:'127.0.0.2'}), null);
  assert.throws(() => store.issue({...base, fingerprint:'invalid'}));
  assert.throws(() => store.issue({...base, previous:undefined}));
});

test('confirmation stores immutable copies of previous trust details', () => {
  const store = createCertificateConfirmations();
  const previous = {host:'old.test', port:3389, fingerprint:'11'.repeat(32)};
  const token = store.issue({userId:1, tokenVersion:0, connectionId:2, host:'new.test', port:3390, fingerprint:'22'.repeat(32), previous, ip:'::1'});
  previous.host = 'tampered.test'; previous.fingerprint = '33'.repeat(32);
  const item = store.consume(token, {userId:1, tokenVersion:0, connectionId:2, ip:'::1'});
  assert.equal(item.previous.host, 'old.test');
  assert.equal(item.previous.fingerprint, '11:'.repeat(31)+'11');
});

test('a certificate challenge cannot be used by another session of the same user', () => {
  const store = createCertificateConfirmations();
  const base = {userId:1, tokenVersion:0, sessionId:'session-a', connectionId:2, host:'srv.test', port:3389, fingerprint:'ab'.repeat(32), previous:null, ip:'::1'};
  const token = store.issue(base);
  assert.equal(store.consume(token, {...base, sessionId:'session-b'}), null);
  assert.equal(store.consume(token, base), null);
  assert.ok(store.consume(store.issue(base), base));
});
