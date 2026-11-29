'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { handleServerError } = require('../src/server-error-handler');
const secret = 'password-private-/some/internal/path';

function capture(run) {
  const saved = console.error; const output = [];
  console.error = (...args) => output.push(args.join(' '));
  try { run(output); } finally { console.error = saved; }
}

test('unexpected exceptions yield matching opaque ID without exposing exception data', () => {
  const err = new Error(secret); err.body = secret;
  const res = { status(value) { this.code = value; return this; }, json(value) { this.body = value; } };
  capture((output) => {
    handleServerError(err, {}, res, () => assert.fail('unexpected forwarding'));
    assert.equal(res.code, 500); assert.equal(res.body.code, 'INTERNAL_ERROR');
    assert.match(res.body.error_id, /^[a-f0-9-]{36}$/);
    assert.ok(output[0].includes(res.body.error_id));
    assert.ok(!output.join('').includes(secret)); assert.ok(!JSON.stringify(res.body).includes(secret));
  });
});

test('headers-sent errors are forwarded without the original exception', () => {
  let forwarded;
  capture((output) => {
    handleServerError(new Error(secret), {}, { headersSent: true }, (err) => { forwarded = err; });
    assert.ok(!String(forwarded).includes(secret));
    assert.ok(!output.join('').includes(secret));
  });
});

test('HTTP middleware sends a generic error and remains available', async (t) => {
  const app = express();
  app.get('/broken', () => { const err = new Error(secret); err.body = secret; throw err; });
  app.get('/ok', (_req, res) => res.send('ok'));
  app.use(handleServerError);
  const server = await new Promise((resolve) => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const saved = console.error; const logs = [];
  console.error = (...args) => logs.push(args.join(' '));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(base + '/broken'); const body = await res.json();
    assert.equal(res.status, 500); assert.equal(body.code, 'INTERNAL_ERROR');
    assert.ok(logs[0].includes(body.error_id));
    assert.ok(!logs.join('').includes(secret)); assert.ok(!JSON.stringify(body).includes(secret));
    assert.equal((await fetch(base + '/ok')).status, 200);
  } finally { console.error = saved; }
});
