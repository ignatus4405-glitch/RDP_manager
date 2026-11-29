'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { handleJsonError } = require('../src/json-error-handler');

function response() {
  return { statusCode: 0, body: null, status(code) { this.statusCode = code; return this; }, json(data) { this.body = data; return this; } };
}

test('unexpected parser errors and sent-header path never propagate sensitive error data', () => {
  const secret = 'private-password-value';
  const err = Object.assign(new Error(secret), { body: secret, type: 'not-recognised' });
  const res = response(); let forwarded = null;
  const oldLog = console.error; const logs = [];
  console.error = (...args) => logs.push(args.join(' '));
  try { handleJsonError(err, {}, res, (e) => { forwarded = e; }); }
  finally { console.error = oldLog; }
  assert.equal(res.statusCode, 500); assert.equal(res.body.code, 'INTERNAL_ERROR');
  assert.equal(forwarded, null);
  assert.ok(!JSON.stringify(res.body).includes(secret)); assert.ok(!logs.join(' ').includes(secret));
  const sent = response(); sent.headersSent = true;
  handleJsonError(err, {}, sent, (e) => { forwarded = e; });
  assert.notEqual(forwarded, err); assert.ok(!String(forwarded).includes(secret));
});

test('aborted requests do not forward parser errors or try to respond', () => {
  const res = response(); let forwarded = false;
  handleJsonError({ body: 'secret' }, { aborted: true }, res, () => { forwarded = true; });
  assert.equal(res.statusCode, 0); assert.equal(forwarded, false);
});
