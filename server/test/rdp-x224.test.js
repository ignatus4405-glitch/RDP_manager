'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {sanitizeX224Request} = require('../src/rdp-x224');
const clean = Buffer.from('030000130ee000000000000100080003000000', 'hex');
test('strips routing cookie and keeps only validated negotiation before TLS', () => {
  const cookie = Buffer.from('Cookie: mstshash=secret-login\r\n');
  const req = Buffer.concat([clean.subarray(0,11),cookie,clean.subarray(11)]);
  req.writeUInt16BE(req.length,2); req[4] = req.length-5;
  assert.deepEqual(sanitizeX224Request(req), clean);
  assert.deepEqual(sanitizeX224Request(clean), clean);
});
test('rejects malformed and unsupported fields instead of forwarding them', () => {
  for (const mutate of [b => b[0]=2, b => b[4]=0, b=>b[6]=1, b=>b[11]=2, b=>b[12]=8, b=>b[15]=4, b=>b[13]=9]) {
    const b=Buffer.from(clean); mutate(b); assert.throws(()=>sanitizeX224Request(b));
  }
  const extra=Buffer.concat([clean,Buffer.from('secret')]); extra.writeUInt16BE(extra.length,2); extra[4]=extra.length-5;
  assert.throws(()=>sanitizeX224Request(extra));
});
