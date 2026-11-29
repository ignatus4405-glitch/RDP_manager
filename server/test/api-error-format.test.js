'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { apiErrorFormat } = require('../src/api-error-format');
const { handleJsonError } = require('../src/json-error-handler');
const { handleServerError } = require('../src/server-error-handler');

test('API errors have stable codes and never expose arbitrary fields', async (t) => {
  const app = express(); app.use('/api', apiErrorFormat); app.use(express.json({ limit: '128b' })); app.use(handleJsonError);
  app.get('/api/ok', (_req, res) => res.json({ value: 1, error: 'ordinary data' }));
  for (const status of [400, 401, 403, 404, 409, 413, 415, 429, 503]) app.get(`/api/status/${status}`, (_req, res) => res.status(status).json({ error: 'safe message', password: 'leak marker', extra: '/private/path' }));
  app.get('/api/special', (_req, res) => res.status(403).json({ error: 'change password', code: 'PASSWORD_CHANGE_REQUIRED' }));
  app.get('/api/leaky', (_req, res) => res.status(500).json({ error: 'secret /private/path', code: 'INTERNAL_ERROR' }));
  app.get('/api/broken', () => { throw new Error('secret /private/path'); });
  app.post('/api/body', (_req, res) => res.json({ ok: true })); app.use(handleServerError);
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual(await (await fetch(base + '/api/ok')).json(), { value: 1, error: 'ordinary data' });
  const codes = ['BAD_REQUEST', 'UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND', 'CONFLICT', 'PAYLOAD_TOO_LARGE', 'UNSUPPORTED_MEDIA_TYPE', 'RATE_LIMITED', 'SERVICE_UNAVAILABLE'];
  for (const [index, status] of [400, 401, 403, 404, 409, 413, 415, 429, 503].entries()) {
    const result = await fetch(base + '/api/status/' + status); const body = await result.json();
    assert.equal(result.status, status); assert.deepEqual(body, { error: status === 503 ? 'Сервер временно занят. Повторите попытку позже.' : 'safe message', code: codes[index] });
  }
  assert.equal((await (await fetch(base + '/api/special')).json()).code, 'PASSWORD_CHANGE_REQUIRED');
  const bad = await fetch(base + '/api/body', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{secret' });
  assert.equal(bad.status, 400); assert.equal((await bad.json()).code, 'INVALID_JSON');
  const leaky = await (await fetch(base + '/api/leaky')).json(); assert.equal(leaky.error, 'Внутренняя ошибка сервера');
  const broken = await fetch(base + '/api/broken'); const body = await broken.json();
  assert.equal(broken.status, 500); assert.equal(body.code, 'INTERNAL_ERROR'); assert.match(body.error_id, /^[a-f0-9-]{36}$/);
  assert.ok(!JSON.stringify(body).includes('secret')); assert.ok(!JSON.stringify(body).includes('/private/path'));
});
