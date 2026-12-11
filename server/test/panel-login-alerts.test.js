'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('admin web panel displays aggregate warnings without forcing logout on poll failure', async () => {
  const html = fs.readFileSync(path.join(__dirname, '../web/index.html'), 'utf8');
  const script = fs.readFileSync(path.join(__dirname, '../web/admin.js'), 'utf8');
  const code = script.slice(script.indexOf('async function pollLoginSecurityAlerts()'), script.indexOf('setInterval(pollLoginSecurityAlerts'));
  const node = { style: {}, textContent: '' }, app = { style: { display: 'block' } }; let status = true;
  const context = vm.createContext({ token: 'token', me: { role: 'admin' }, $: id => id === 'loginSecurityAlert' ? node : app, AbortSignal, fetch: async () => ({ ok: status, json: async () => ({ failed: 5, blocked: 2, windowMinutes: 15, events: [{ kind: 'blocked', at: 1760000000000, username: 'ivanov', ip: '2001:db8::4' }] }) }) });
  vm.runInContext(code, context); await context.pollLoginSecurityAlerts();
  assert.equal(node.style.display, 'block'); assert.match(node.textContent, /попыток: 5/); assert.match(node.textContent, /логин: ivanov/); assert.match(node.textContent, /IP: 2001:db8::4/); assert.equal(node.innerHTML, undefined);
  status = false; await context.pollLoginSecurityAlerts(); assert.match(node.textContent, /Не удалось/); assert.equal(context.token, 'token');
  context.me.role = 'employee'; await context.pollLoginSecurityAlerts(); assert.equal(node.style.display, 'none');
});
