'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const app = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
const auditCode = app.slice(app.indexOf('window.connectionAudit ='), app.indexOf('const TYPE_LABEL'));

test('connection lifecycle reports in order even when connection closes before start returns', async () => {
  let resolveStart; const calls = [];
  const user = { role: 'employee' }, state = { token: 't', user, serverUrl: 'https://server' };
  const ctx = vm.createContext({ window: {}, state, AbortSignal, managedSession:{epoch:()=>0, isClosing:()=>false, refresh:async()=>false}, toast() {}, fetch: async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    if (url.endsWith('/start')) return new Promise(resolve => { resolveStart = resolve; });
    return { ok: true, json: async () => ({ ok: true }) };
  } });
  vm.runInContext(auditCode, ctx);
  const tracker = ctx.window.connectionAudit.start({ id: 5, password: 'not-sent' }, 'DOMAIN\\user');
  tracker.connected(); tracker.ended(); tracker.failed();
  assert.equal(calls.length, 1); assert.deepEqual(calls[0].body, { connection_id: 5, remote_username: 'DOMAIN\\user' });
  resolveStart({ ok: true, json: async () => ({ id: 42 }) });
  for (let i = 0; i < 6; i++) await new Promise(setImmediate);
  assert.deepEqual(calls.slice(1).map(call => call.body.event), ['connected', 'ended']);
  assert.ok(calls.every(call => !JSON.stringify(call).includes('not-sent')));
});

test('failure after connection is recorded as end; external launch stays unknown', async () => {
  const calls = [], state = { token: 't', user: {}, serverUrl: '' };
  const ctx = vm.createContext({ window: {}, state, AbortSignal, managedSession:{epoch:()=>0, isClosing:()=>false, refresh:async()=>false}, toast() {}, fetch: async (url, opts) => { calls.push(JSON.parse(opts.body)); return { ok: true, json: async () => url.endsWith('/start') ? { id: 9 } : {} }; } });
  vm.runInContext(auditCode, ctx);
  const a = ctx.window.connectionAudit.start({ id: 1 }); a.connected(); a.failed();
  const b = ctx.window.connectionAudit.start({ id: 2 }); b.unknown(); b.ended();
  for (let i = 0; i < 6; i++) await new Promise(setImmediate);
  assert.deepEqual(calls.filter(x => x.event).map(x => x.event).sort(), ['connected', 'ended', 'unknown']);
});

test('admin journal uses filters and text-only rows, discards late responses on reset', async () => {
  const script = fs.readFileSync(path.join(__dirname, '../renderer/connection-journal.js'), 'utf8');
  assert.equal(script, fs.readFileSync(path.join(__dirname, '../../server/web/connection-journal.js'), 'utf8'));
  class El {
    constructor() { this.value = ''; this._text = ''; this.children = []; this.listeners = {}; this.hidden = false; }
    set textContent(v) { this._text = v; this.children = []; } get textContent() { return this._text + this.children.map(x => x.textContent).join(''); }
    appendChild(el) { if (el.fragment) this.children.push(...el.children); else this.children.push(el); }
    addEventListener(type, fn) { this.listeners[type] = fn; }
  }
  const ids = ['connectionJournalFilter','connectionJournalBody','connectionJournalStatus','connectionJournalMore','connectionJournalUser','connectionJournalRemoteUser','connectionJournalClear','connectionJournalName','connectionJournalType','connectionJournalResult','connectionJournalFrom','connectionJournalTo'];
  const nodes = Object.fromEntries(ids.map(id => [id, new El()])); let resolve, url;
  const user = { role: 'admin' }, state = { token: 't', user };
  const document = { getElementById: id => nodes[id], createElement: () => new El(), createDocumentFragment: () => Object.assign(new El(), { fragment: true }) };
  const ctx = vm.createContext({ window: {}, document, URLSearchParams, AbortSignal, fetch: (u) => { url = u; return new Promise(r => { resolve = r; }); } });
  vm.runInContext(script, ctx);
  const ui = ctx.window.initConnectionJournal({ baseUrl: () => '', session: () => state, isVisible: () => true });
  nodes.connectionJournalUser.value = 'Иван'; nodes.connectionJournalType.value = 'ssh'; nodes.connectionJournalRemoteUser.value = 'alice';
  const pending = ui.load(); assert.match(url, /type=ssh/); assert.match(url, /username=/); assert.match(url, /remote_username=alice/);
  resolve({ ok: true, json: async () => ({ events: [{ started_at: 1000, username: '<script>', remote_username: '<img>', connection_name: 'Test', connection_type: 'ssh', outcome: 'connected', ended_at: 5000 }], nextCursor: null }) }); await pending;
  assert.equal(nodes.connectionJournalBody.children.length, 1); assert.equal(nodes.connectionJournalBody.children[0].children.length, 8); assert.match(nodes.connectionJournalBody.textContent, /<script>/); assert.match(nodes.connectionJournalBody.textContent, /<img>/); assert.equal(nodes.connectionJournalBody.innerHTML, undefined);
  const late = ui.load(); ui.reset(); resolve({ ok: true, json: async () => ({ events: [{ username: 'STALE' }], nextCursor: null }) }); await late;
  assert.equal(nodes.connectionJournalBody.textContent, '');
  nodes.connectionJournalClear.listeners.click(); assert.equal(nodes.connectionJournalUser.value, ''); assert.equal(nodes.connectionJournalRemoteUser.value, ''); assert.equal(nodes.connectionJournalType.value, '');
  resolve({ ok: true, json: async () => ({ events: [{ started_at: 1, username: 'manager', connection_name: 'legacy', connection_type: 'rdp', outcome: 'unknown' }], nextCursor: null }) });
  await new Promise(setImmediate); assert.match(nodes.connectionJournalBody.textContent, /Неизвестно/);
});
