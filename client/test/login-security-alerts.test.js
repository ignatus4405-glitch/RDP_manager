'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
const code = source.slice(source.indexOf('async function pollLoginSecurityAlerts()'), source.indexOf('setInterval(pollLoginSecurityAlerts'));

test('admin alert polling shows counters without logging out on expiration', async () => {
  const node = { textContent: '', hidden: true, classList: { add() { node.hidden = true; }, remove() { node.hidden = false; }, toggle(_name, value) { node.hidden = value; } } };
  const app = { classList: { contains: () => false } };
  let status = 200, calls = 0, data = { failed: 2, blocked: 1, windowMinutes: 15, events: [{ kind: 'failed', at: 1760000000000, username: '<img src=x onerror=alert(1)>', ip: '192.0.2.9' }] };
  const state = { token: 'test-token', serverUrl: 'https://example.test', user: { role: 'admin' } };
  const ctx = vm.createContext({ state, $: id => id === 'loginSecurityAlert' ? node : app, AbortSignal, fetch: async (url, opts) => { calls++; assert.equal(url, 'https://example.test/api/security/login-alerts'); assert.equal(opts.redirect, 'error'); return { ok: status === 200, json: async () => data }; } });
  vm.runInContext(code, ctx); await ctx.pollLoginSecurityAlerts();
  assert.equal(node.hidden, false); assert.match(node.textContent, /попыток: 2/); assert.match(node.textContent, /ограничителем: 1/); assert.match(node.textContent, /логин: <img src=x onerror=alert\(1\)>/); assert.match(node.textContent, /IP: 192\.0\.2\.9/); assert.equal(node.innerHTML, undefined);
  status = 401; await ctx.pollLoginSecurityAlerts(); assert.equal(state.token, 'test-token'); assert.match(node.textContent, /Не удалось/);
  status = 200; data = { failed: 0, blocked: 0, windowMinutes: 15 }; await ctx.pollLoginSecurityAlerts(); assert.equal(node.hidden, true);
  state.user.role = 'employee'; await ctx.pollLoginSecurityAlerts(); assert.equal(calls, 3); assert.equal(node.hidden, true);
});

test('late alert response cannot display data for a signed-out user', async () => {
  const node = { textContent: '', classList: { add() {}, remove() {}, toggle() {} } };
  const state = { token: 'old', serverUrl: 'https://server', user: { role: 'admin' } }; let resolve;
  const ctx = vm.createContext({ state, $: id => id === 'loginSecurityAlert' ? node : { classList: { contains: () => false } }, AbortSignal, fetch: () => new Promise(r => { resolve = r; }) });
  vm.runInContext(code, ctx); const pending = ctx.pollLoginSecurityAlerts(); state.token = null; state.user = null;
  resolve({ ok: true, json: async () => ({ failed: 8, blocked: 0, windowMinutes: 15 }) }); await pending;
  assert.equal(node.textContent, '');
});
