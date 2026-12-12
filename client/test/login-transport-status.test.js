'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
const init = source.slice(source.indexOf("$('serverUrl').value = state.serverUrl;"), source.indexOf('async function checkServerBeforeLogin'));

test('login transport status updates for saved and edited addresses', () => {
  const listeners = {};
  const input = { value: '', addEventListener(type, cb) { listeners[type] = cb; } };
  const status = { dataset: {}, textContent: '' };
  const state = { serverUrl: 'http://127.0.0.1:8720' };
  vm.runInNewContext(init, { state, URL, $: (id) => id === 'serverUrl' ? input : status });
  assert.equal(status.dataset.kind, 'http'); assert.match(status.textContent, /не шифруется/);
  input.value = ' HTTPS://example.com:8720 '; listeners.input();
  assert.equal(status.dataset.kind, 'https'); assert.match(status.textContent, /сертификат/);
  input.value = 'https://'; listeners.input(); assert.equal(status.dataset.kind, 'unknown');
  input.value = 'http://example.com'; listeners.change(); assert.equal(status.dataset.kind, 'http');
  input.value = 'ftp://example.com'; listeners.input(); assert.equal(status.dataset.kind, 'unknown');
  assert.match(html, /aria-describedby="serverTransportStatus"/);
  assert.match(html, /id="serverTransportStatus"[^>]*role="status"/);
  assert.match(source, /async function doLogin\(\) \{\s*if \(loginInProgress\) return;\s*updateServerTransportStatus\(\)/);
});
