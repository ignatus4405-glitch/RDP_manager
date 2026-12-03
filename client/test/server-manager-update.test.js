'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { compareVersions } = require('../server-manager-utils');
const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const checker = main.slice(main.indexOf('function getManagedServerVersion()'), main.indexOf('function sendServerManagerUpdate('));

test('server check reads installed server version, not app version, and fails closed if missing', async () => {
  let version = '1.2.3\n', response = { ok: true, json: async () => ({ tag_name: 'v1.3.0', html_url: 'https://github.com/ignatus4405-glitch/RDP_manager/releases/tag/v1.3.0' }) };
  const ctx = vm.createContext({ app: { isPackaged: true, getVersion() { throw new Error('client version must not be used'); } }, path, process: { execPath: '/installed/app.exe' }, fs: { readFileSync(file) { assert.equal(file, path.join('/installed', 'server', 'server-version.txt')); if (version === null) throw new Error('missing'); return version; } }, compareVersions, fetch: async () => response, AbortSignal, GH_RELEASES_LATEST: 'https://api.github.com/example', RELEASE_PAGE: 'https://github.com/ignatus4405-glitch/RDP_manager/releases/latest' });
  vm.runInContext(checker, ctx);
  let result = await ctx.checkServerManagerUpdates();
  assert.equal(result.current, '1.2.3'); assert.equal(result.latest, '1.3.0'); assert.equal(result.available, true);
  response = { ok: true, json: async () => ({ tag_name: 'v1.2.3', html_url: 'https://evil.example/' }) };
  result = await ctx.checkServerManagerUpdates(); assert.equal(result.available, false); assert.equal(result.releaseUrl, ctx.RELEASE_PAGE);
  response = { ok: false, status: 429 }; await assert.rejects(ctx.checkServerManagerUpdates(), /429/);
  version = null; await assert.rejects(ctx.checkServerManagerUpdates(), /определить версию/);
});

test('server update UI uses dedicated channel, presents result and failure and prevents duplicate requests', async () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/server-manager.js'), 'utf8');
  const block = src.slice(src.indexOf('let serverReleaseUrl'), src.indexOf('function renderUpdateState'));
  const elements = Object.fromEntries(['serverUpdateMessage', 'btnCheckServerUpdates', 'btnServerRelease'].map(id => [id, { textContent: '', disabled: false, hidden: true, classList: { add() { elements[id].hidden = true; }, remove() { elements[id].hidden = false; } } }]));
  let calls = 0, resolve, reject;
  const server = { checkUpdates() { calls++; return new Promise((ok, fail) => { resolve = ok; reject = fail; }); } };
  const ctx = vm.createContext({ $: id => elements[id], server }); vm.runInContext(block, ctx);
  let pending = ctx.checkServerUpdates(); await ctx.checkServerUpdates(); assert.equal(calls, 1); assert.equal(elements.btnCheckServerUpdates.disabled, true);
  resolve({ current: '1.2.3', latest: '1.3.0', available: true, releaseUrl: 'https://github.com/x' }); await pending;
  assert.match(elements.serverUpdateMessage.textContent, /1\.2\.3.*1\.3\.0/); assert.equal(elements.btnServerRelease.hidden, false); assert.equal(elements.btnCheckServerUpdates.disabled, false);
  pending = ctx.checkServerUpdates(); reject(new Error('offline')); await pending;
  assert.match(elements.serverUpdateMessage.textContent, /offline/); assert.equal(elements.btnServerRelease.hidden, true);
  assert.match(src, /server\.onUpdateResult\(renderServerUpdate\)/);
  assert.match(src, /btnServerRelease.*server\.openRelease\(serverReleaseUrl\)/);
});

test('server check is wired through restricted server-manager IPC and has its own controls', () => {
  const preload = fs.readFileSync(path.join(__dirname, '../preload-server-manager.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '../renderer/server-manager.html'), 'utf8');
  assert.match(preload, /checkUpdates: \(\) => ipcRenderer\.invoke\('server-manager-update-check'\)/);
  assert.match(main, /ipcMain\.handle\('server-manager-update-check', async \(event\) => \{\s*requireServerManager\(event\)/);
  assert.match(html, /id="btnCheckServerUpdates"/); assert.match(html, /id="btnCheckUpdates"/);
  assert.match(html, /id="serverUpdateMessage"/); assert.match(html, /id="updateMessage"/);
});
