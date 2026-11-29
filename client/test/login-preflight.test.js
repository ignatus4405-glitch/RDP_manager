'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
const script = source.slice(source.indexOf('async function checkServerBeforeLogin'), source.indexOf('function logout()'));

function harness(fetch) {
  const elements = {
    serverUrl: { value: 'https://example.test:8720' }, loginUsername: { value: 'admin' },
    loginPassword: { value: 'super-secret' }, loginError: { textContent: '' }, btnLogin: { disabled: false, textContent: '' },
  };
  const state = {}; const storage = new Map(); let entered = 0;
  const context = vm.createContext({ $, state, fetch, AbortSignal, updateServerTransportStatus() {},
    localStorage: { setItem(k, v) { storage.set(k, v); } }, sessionStorage: { setItem(k, v) { storage.set(k, v); } },
    enterApp() { entered++; }, console });
  function $(id) { return elements[id]; }
  vm.runInContext(script, context);
  return { elements, state, get entered() { return entered; }, login: () => vm.runInContext('doLogin()', context) };
}

test('health check runs without credentials before sending password and rejects redirects', async () => {
  const calls = [];
  const app = harness(async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, json: async () => url.endsWith('/health') ? { ok: true, service: 'rdp-manager-server' } : { token: 'token', user: { id: 1 } } };
  });
  await app.login();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://example.test:8720/api/health');
  assert.equal(calls[0].opts.method, 'GET'); assert.equal(calls[0].opts.credentials, 'omit');
  assert.equal(calls[0].opts.redirect, 'error'); assert.equal(calls[0].opts.body, undefined); assert.equal(calls[0].opts.headers, undefined);
  assert.equal(calls[1].opts.redirect, 'error'); assert.equal(calls[1].opts.credentials, 'omit');
  assert.equal(JSON.parse(calls[1].opts.body).password, 'super-secret');
  assert.equal(app.entered, 1); assert.equal(app.elements.btnLogin.disabled, false);
});

test('failed, unexpected or redirected health check never sends credentials', async () => {
  for (const fetch of [async () => { throw new Error('redirect or network'); }, async () => ({ ok: false }), async () => ({ ok: true, json: async () => ({ ok: true, service: 'other' }) }), async () => ({ ok: true, json: async () => { throw new Error('invalid'); } })]) {
    let calls = 0;
    const app = harness(async (...args) => { calls++; return fetch(...args); });
    await app.login();
    assert.equal(calls, 1); assert.match(app.elements.loginError.textContent, /проверить сервер/);
    assert.equal(app.entered, 0); assert.equal(app.elements.btnLogin.disabled, false);
  }
});

test('repeated keyboard or button submits cannot start parallel logins', async () => {
  let release; let calls = 0;
  const app = harness(async (url) => { calls++; if (url.endsWith('/health')) { await new Promise((resolve) => { release = resolve; }); return { ok: true, json: async () => ({ ok: true, service: 'rdp-manager-server' }) }; } return { ok: true, json: async () => ({ token: 'token', user: {} }) }; });
  const first = app.login(); await app.login(); assert.equal(calls, 1);
  release(); await first; assert.equal(calls, 2);
});

test('real HTTP health check rejects a redirect before any login request', async (t) => {
  const http = require('node:http');
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ path: req.url, authorization: req.headers.authorization });
    if (req.url === '/api/health') { res.writeHead(302, { location: '/different' }); return res.end(); }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, service: 'rdp-manager-server' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const app = harness(globalThis.fetch);
  app.elements.serverUrl.value = `http://127.0.0.1:${server.address().port}`;
  await app.login();
  assert.deepEqual(seen, [{ path: '/api/health', authorization: undefined }]);
  assert.match(app.elements.loginError.textContent, /проверить сервер/);
  assert.equal(app.entered, 0);
});
