'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('panel escapes user fields and dispatches actions without inline JavaScript', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../web/admin.js'), 'utf8');
  const render = source.slice(source.indexOf('async function refresh()'), source.indexOf('async function toggleDisable'));
  let handler, calls = [];
  const table = { innerHTML: '', addEventListener(_name, fn) { handler = fn; }, contains: button => button.inside };
  const elements = { usersTable: table, stConnections: {}, stDocuments: {}, stUsers: {}, stAdmins: {} };
  const user = { id: 7, username: `bad'"<svg onload=alert(1)>`, full_name: '<img>', role: 'admin" onclick="evil()', disabled: false };
  const context = vm.createContext({ $: id => elements[id], api: async route => route === '/stats' ? {} : { users: [user] }, toast: error => { throw new Error(error); }, toggleDisable: (id, value) => calls.push(['toggle', id, value]), resetPass: (id, name) => calls.push(['reset', id, name]), removeUser: (id, name) => calls.push(['delete', id, name]) });
  vm.runInContext(render, context);
  await context.refresh();
  assert.doesNotMatch(table.innerHTML, /<svg|<img|class="badge admin" onclick/);
  assert.match(table.innerHTML, /&lt;svg/);
  assert.match(table.innerHTML, /class="badge employee"/);
  const click = dataset => handler({ target: { closest: () => ({ inside: true, dataset }) } });
  click({ action: 'reset', id: '7', username: user.username });
  click({ action: 'delete', id: '7', username: user.username });
  click({ action: 'toggle', id: '7', disabled: '1' });
  click({ action: 'toggle', id: 'NaN', disabled: '1' });
  assert.deepEqual(calls, [['reset', 7, user.username], ['delete', 7, user.username], ['toggle', 7, true]]);
});
