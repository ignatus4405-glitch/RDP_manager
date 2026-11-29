'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const { createApiRateLimiter, parseApiRateLimit } = require('../src/api-rate-limiter');

test('fixed windows count per socket IP and expire; memory has a hard bound', () => {
  let time = 0;
  const limiter = createApiRateLimiter({ limit: 2, windowMs: 60_000, maxEntries: 2, now: () => time });
  assert.equal(limiter.take('::ffff:192.0.2.1').allowed, true);
  assert.equal(limiter.take('192.0.2.1').allowed, true);
  assert.deepEqual(limiter.take('192.0.2.1'), { allowed: false, status: 429, retry: 60 });
  assert.equal(limiter.take('192.0.2.2').allowed, true);
  assert.equal(limiter.take('192.0.2.3').status, 503);
  time = 59_001; assert.equal(limiter.take('192.0.2.1').retry, 1);
  time = 60_000; assert.equal(limiter.take('192.0.2.3').status, 503);
  time = 60_001; assert.equal(limiter.take('192.0.2.3').allowed, true);
  assert.equal(limiter.take('192.0.2.1').allowed, true);
  assert.equal(parseApiRateLimit('1500'), 1500);
  for (const invalid of ['', '0', '-1', '1.5', '100001', '1x']) assert.throws(() => parseApiRateLimit(invalid));
});

test('API middleware uses socket IP, ignores forwarded headers, and blocks before JSON parsing', async (t) => {
  const app = express();
  app.use('/api', createApiRateLimiter({ limit: 2 }).middleware);
  app.use(express.json({ limit: '2mb' }));
  app.get('/api/health', (_req, res) => res.json({ ok: true }));
  app.post('/api/test', (_req, res) => res.json({ ok: true }));
  app.get('/other', (_req, res) => res.send('ok'));
  const server = await new Promise((resolve) => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(base + '/api/health', { headers: { 'x-forwarded-for': '192.0.2.1' } })).status, 200);
  assert.equal((await fetch(base + '/api/health', { headers: { 'x-forwarded-for': '192.0.2.2' } })).status, 200);
  const blocked = await fetch(base + '/api/test', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.3' }, body: '{invalid' });
  assert.equal(blocked.status, 429); assert.equal((await blocked.json()).code, 'RATE_LIMITED'); assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  assert.equal((await fetch(base + '/other')).status, 200);
});

test('server mounts the API limiter before JSON parsing', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf8');
  const limiter = source.indexOf("app.use('/api', createApiRateLimiter().middleware)");
  const parser = source.indexOf('app.use(express.json(');
  assert.ok(limiter >= 0 && limiter < parser);
});
