'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
for (const type of ['desktop', 'web']) test(`${type} journal displays safely, pages and ignores stale response`, async () => {
  const source = fs.readFileSync(path.join(__dirname, type === 'web' ? '../web/index.html' : '../../client/renderer/app.js'), 'utf8');
  const code = source.slice(source.indexOf('let journalCursor = null'), source.indexOf("$('journalMore').addEventListener('click', () => loadLoginJournal(true));") + "$('journalMore').addEventListener('click', () => loadLoginJournal(true));".length);
  class Element {
    constructor() { this.children = []; this.style = {}; this.classList = { add() {}, toggle() {} }; this._text = ''; }
    set textContent(value) { this._text = value; this.children = []; }
    get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
    appendChild(child) { if (child.fragment) this.children.push(...child.children); else this.children.push(child); }
    addEventListener() {}
  }
  const elements = Object.fromEntries(['journalRefresh', 'journalMore', 'journalContent', 'journalStatus'].map(id => [id, new Element()]));
  const document = { createElement: () => new Element(), createDocumentFragment: () => Object.assign(new Element(), { fragment: true }) };
  let resolve, requests = [];
  const user = { role: 'admin' }, context = { document, $: id => elements[id], state: { token: 't', user, serverUrl: 'https://server' }, token: 't', me: user, AbortSignal, fetch: (url) => { requests.push(url); return new Promise(r => { resolve = r; }); } };
  const ctx = vm.createContext(context); vm.runInContext(code, ctx);
  const first = ctx.loadLoginJournal(); resolve({ ok: true, json: async () => ({ events: [{ at: 1000, kind: 'failed', username: '<script>', ip: '127.0.0.1' }], nextCursor: 5, writeFailed: false }) }); await first;
  assert.match(elements.journalContent.textContent, /<script>/); assert.match(elements.journalContent.textContent, /Неудачный вход/); assert.equal(elements.journalContent.children[0].children.length, 4); assert.equal(elements.journalContent.innerHTML, undefined);
  const more = ctx.loadLoginJournal(true); assert.match(requests[1], /before=5/); resolve({ ok: true, json: async () => ({ events: [{ at: 1001, kind: 'success', username: 'second', ip: '::1' }], nextCursor: null, writeFailed: false }) }); await more;
  assert.match(elements.journalContent.textContent, /second/); assert.match(elements.journalContent.textContent, /Успешный вход/); assert.match(elements.journalContent.textContent, /<script>/);
  const pending = ctx.loadLoginJournal(); if (type === 'web') ctx.token = null; else ctx.state.token = null;
  resolve({ ok: true, json: async () => ({ events: [{ at: 1, username: 'STALE' }], nextCursor: null }) }); await pending;
  assert.doesNotMatch(elements.journalContent.textContent, /STALE/);
});
