'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
const render = source.slice(source.indexOf('function renderConnections()'), source.indexOf('/* ================= Встроенная RDP-сессия'));
const modal = source.slice(source.indexOf('function openConnectionModal(conn)'), source.indexOf("$('btnAddConnection').addEventListener"));
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

test('only cards with a shared server password carry the shared marker', () => {
  const grid = { innerHTML: '' }; const empty = { classList: { toggle() {} } };
  const state = { connections: [
    { id: 1, name: 'Общий', type: 'rdp', category: 'A', address: 'host', has_secret: 1, password: 'must-not-be-rendered' },
    { id: 2, name: '<private>', type: 'rdp', category: 'A', address: 'host2', has_secret: 0 },
  ] };
  const context = vm.createContext({ $, state, isAdmin: () => false, esc, TYPE_LABEL: { rdp: 'RDP' } });
  function $(id) { return id === 'connectionsGrid' ? grid : empty; }
  vm.runInContext(render + '\nrenderConnections();', context);
  assert.equal((grid.innerHTML.match(/class="chip shared-secret"/g) || []).length, 1);
  assert.match(grid.innerHTML, /Общий пароль/); assert.match(grid.innerHTML, /&lt;private&gt;/);
  assert.doesNotMatch(grid.innerHTML, /must-not-be-rendered/);
});

test('admin form explains shared access without exposing saved password', () => {
  const input = { value: 'rdp', addEventListener() {} };
  const wrap = { style: {}, classList: { toggle() {} } };
  const elements = { fType: input, fPortWrap: wrap, fPortLabel: {}, fRustDeskConfig: wrap, fDomainWrap: wrap, fSecretWrap: wrap };
  let markup = '';
  const ctx = vm.createContext({ $: (id) => elements[id], state: { meta: { categories: [] } }, esc, closeModal() {}, openModal(_title, body) { markup = body; } });
  vm.runInContext(modal, ctx);
  ctx.connection = { type: 'rdp', name: 'Тест', address: 'host', category: 'A', tags: '', username: '', description: '', has_secret: true, password: 'must-not-be-rendered' };
  vm.runInContext('openConnectionModal(connection)', ctx);
  assert.match(markup, /aria-describedby="fSharedSecretWarning"/);
  assert.match(markup, /Все активные пользователи после смены начального пароля/);
  assert.match(markup, /в том числе через API/);
  assert.match(markup, /Не сохраняйте здесь личный пароль/);
  assert.match(markup, /не локальные личные данные RDP\/RustDesk/);
  assert.match(markup, /id="fClearPassword"/);
  assert.doesNotMatch(markup, /must-not-be-rendered/);
});

test('shared-password warning is hidden for RustDesk and AnyDesk card types', () => {
  const listeners = {};
  const input = { value: 'rdp', addEventListener(type, cb) { listeners[type] = cb; } };
  const wrap = () => ({ style: {}, hidden: false, classList: { toggle(_class, value) { this.owner.hidden = value; } } });
  const makeWrap = () => { const el = wrap(); el.classList.owner = el; return el; };
  const elements = { fType: input, fPort: { value: 3389 }, fPortWrap: makeWrap(), fPortLabel: {}, fRustDeskConfig: makeWrap(), fDomainWrap: makeWrap(), fSecretWrap: makeWrap() };
  const ctx = vm.createContext({ $: (id) => elements[id], state: { meta: { categories: [] } }, esc, closeModal() {}, openModal() {} });
  vm.runInContext(modal + '\nopenConnectionModal(null)', ctx);
  assert.equal(elements.fSecretWrap.hidden, false);
  for (const type of ['rustdesk', 'anydesk']) { input.value = type; listeners.change(); assert.equal(elements.fSecretWrap.hidden, true); }
  input.value = 'ssh'; listeners.change(); assert.equal(elements.fSecretWrap.hidden, false);
});
