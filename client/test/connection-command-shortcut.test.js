'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
const handler = source.slice(source.indexOf('function handleConnectionCommandShortcut'), source.indexOf('async function enterApp'));

function setup() {
  const ids = ['appView', 'connectionsView', 'loginView', 'requiredPasswordView', 'modalBackdrop', 'rdpOverlay', 'rustdeskOverlay', 'sshOverlay', 'webOverlay'];
  const elements = Object.fromEntries(ids.map((id) => [id, { hidden: !['appView', 'connectionsView'].includes(id), classList: { contains(name) { return name === 'hidden' && elements[id].hidden; } } }]));
  let listener, admin = true, dialog = false, created = 0, refreshed = 0;
  const document = { querySelector: () => dialog ? {} : null, addEventListener(_type, fn) { listener = fn; } };
  vm.runInNewContext(handler, { document, $: (id) => elements[id], isAdmin: () => admin, openConnectionModal(value) { assert.equal(value, null); created++; }, loadConnections() { refreshed++; } });
  return { elements, setAdmin: (v) => { admin = v; }, setDialog: (v) => { dialog = v; }, get created() { return created; }, get refreshed() { return refreshed; }, trigger(attrs) { let prevented = false; listener({ target: {}, preventDefault() { prevented = true; }, ...attrs }); return prevented; } };
}
const create = { ctrlKey: true, code: 'KeyN', key: 'т' };
const refresh = { key: 'F5' };
test('Ctrl+N opens new connection only for administrator; F5 refreshes current connections view', () => {
  const app = setup();
  assert.equal(app.trigger(create), true); assert.equal(app.created, 1);
  app.setAdmin(false); assert.equal(app.trigger(create), false); assert.equal(app.created, 1);
  assert.equal(app.trigger(refresh), true); assert.equal(app.refreshed, 1);
  app.elements.connectionsView.hidden = true; assert.equal(app.trigger(refresh), false); assert.equal(app.refreshed, 1);
});
test('commands leave sessions, dialogs, login, editing and modified or repeated keys alone', () => {
  const app = setup();
  for (const command of [create, refresh]) {
    for (const id of ['modalBackdrop', 'rdpOverlay', 'rustdeskOverlay', 'sshOverlay', 'webOverlay', 'loginView', 'requiredPasswordView']) {
      app.elements[id].hidden = false; assert.equal(app.trigger(command), false, id); app.elements[id].hidden = true;
    }
    app.elements.appView.hidden = true; assert.equal(app.trigger(command), false); app.elements.appView.hidden = false;
    app.setDialog(true); assert.equal(app.trigger(command), false); app.setDialog(false);
    for (const extra of [{ target: { closest: () => ({}) } }, { target: { isContentEditable: true } }, { repeat: true }, { isComposing: true }, { defaultPrevented: true }, { altKey: true }, { shiftKey: true }, { metaKey: true }]) assert.equal(app.trigger({ ...command, ...extra }), false);
  }
  assert.equal(app.trigger({ ...refresh, ctrlKey: true }), false);
  assert.equal(app.created, 0); assert.equal(app.refreshed, 0);
});
