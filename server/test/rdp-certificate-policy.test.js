'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { X509Certificate, createHash } = require('node:crypto');
const { evaluateRdpCertificate: evaluate, normalizeFingerprint } = require('../src/rdp-certificate-policy');

test('certificate decisions are fail-closed and changes override CA trust', () => {
  const make = name => new X509Certificate(fs.readFileSync(path.join(__dirname, 'fixtures', `rdp-policy-${name}.pem`))).raw;
  const raw = make('a'), other = make('b');
  const now = Date.parse(new X509Certificate(raw).validFrom) + 1000;
  const decide = options => evaluate({ ...options, now });
  const fp = createHash('sha256').update(raw).digest('hex').toUpperCase().match(/../g).join(':');
  assert.deepEqual(decide({raw, authorized:true}), {decision:'accept', reason:'trusted_ca', fingerprint:fp});
  assert.deepEqual(decide({raw, authorized:false, authorizationError:'DEPTH_ZERO_SELF_SIGNED_CERT'}), {decision:'confirm', reason:'self_signed', fingerprint:fp});
  assert.equal(decide({raw, pin:fp.toLowerCase()}).reason, 'pinned');
  assert.equal(decide({raw:other, pin:fp, authorized:true}).reason, 'certificate_changed');
  assert.equal(decide({raw, authorizationError:'CERT_HAS_EXPIRED'}).decision, 'reject');
  assert.equal(decide({raw, authorizationError:'UNABLE_TO_VERIFY_LEAF_SIGNATURE'}).decision, 'reject');
  assert.equal(decide({raw, pin:'bad'}).reason, 'invalid_pin');
  assert.equal(evaluate({raw, authorized:true, now:0}).reason, 'certificate_expired_or_not_yet_valid');
  assert.equal(decide({raw:Buffer.from('invalid'), authorized:true}).reason, 'invalid_certificate');
  assert.equal(normalizeFingerprint('11:22'), null);
});


test('a self-signed non-CA Windows-style leaf can be confirmed', () => {
  const cert=new X509Certificate(fs.readFileSync(path.join(__dirname,'fixtures/rdp-selfsigned-leaf.pem')));
  assert.equal(cert.checkIssued(cert),false); // CA:FALSE is normal for an RDP leaf
  assert.equal(cert.verify(cert.publicKey),true);
  const now=Date.parse(cert.validFrom)+1000;
  assert.equal(evaluate({raw:cert.raw,authorizationError:'DEPTH_ZERO_SELF_SIGNED_CERT',now}).decision,'confirm');
  assert.equal(evaluate({raw:cert.raw,authorizationError:'CERT_REVOKED',now}).decision,'reject');
});
