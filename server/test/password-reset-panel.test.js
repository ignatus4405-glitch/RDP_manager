'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('admin reset dialog submits password and clears it on close', async () => {
  const html = fs.readFileSync(path.join(__dirname, '../web/index.html'), 'utf8');
  const script = fs.readFileSync(path.join(__dirname, '../web/admin.js'), 'utf8');
  const code = script.slice(script.indexOf('let resetUserId = null'), script.indexOf('async function removeUser'));
  const elements = {};
  for (const id of ['resetUserName', 'resetPassword', 'resetPasswordHint', 'resetPasswordError', 'resetDialog', 'resetForm', 'resetSubmit', 'resetCancel']) elements[id] = { value: '', textContent: '', disabled: false, events: {}, addEventListener(type, fn) { this.events[type] = fn; }, focus() {}, dispatchEvent() {} };
  elements.resetDialog.showModal = () => { elements.resetDialog.open = true; };
  elements.resetDialog.close = () => { elements.resetDialog.open = false; elements.resetDialog.events.close(); };
  let request, shouldFail = false;
  const ctx = vm.createContext({ $: id => elements[id], Event: function Event(type) { this.type = type; }, api: async (url, opts) => { request = [url, opts]; if (shouldFail) throw new Error('Политика пароля'); }, toast() {}, refresh() {} });
  vm.runInContext(code, ctx);
  ctx.resetPass(17, '<admin>'); assert.equal(elements.resetUserName.textContent, '<admin>'); assert.equal(elements.resetDialog.open, true);
  elements.resetPassword.value = 'a good temporary passphrase'; shouldFail = true;
  await elements.resetForm.events.submit({ preventDefault() {} });
  assert.equal(elements.resetDialog.open, true); assert.equal(elements.resetPasswordError.textContent, 'Политика пароля');
  shouldFail = false; await elements.resetForm.events.submit({ preventDefault() {} });
  assert.equal(request[0], '/users/17/reset-password'); assert.equal(request[1].body.password, 'a good temporary passphrase');
  assert.equal(elements.resetPassword.value, ''); assert.equal(elements.resetDialog.open, false);
  ctx.resetPass(18, 'other'); elements.resetPassword.value = 'private'; elements.resetCancel.events.click(); assert.equal(elements.resetPassword.value, '');
  assert.match(html, /id="resetPasswordHint"/); assert.doesNotMatch(code, /prompt\(/);
});

test('late reset response cannot close a subsequently opened dialog', async () => {
  const html = fs.readFileSync(path.join(__dirname, '../web/index.html'), 'utf8');
  const script = fs.readFileSync(path.join(__dirname, '../web/admin.js'), 'utf8');
  const code = script.slice(script.indexOf('let resetUserId = null'), script.indexOf('async function removeUser'));
  const elements = {};
  for (const id of ['resetUserName', 'resetPassword', 'resetPasswordError', 'resetDialog', 'resetForm', 'resetSubmit', 'resetCancel']) elements[id] = { value: '', textContent: '', disabled: false, events: {}, addEventListener(type, fn) { this.events[type] = fn; }, focus() {}, dispatchEvent() {} };
  elements.resetDialog.showModal = () => { elements.resetDialog.open = true; };
  elements.resetDialog.close = () => { elements.resetDialog.open = false; elements.resetDialog.events.close(); };
  let resolve; const ctx = vm.createContext({ $: id => elements[id], Event: function() {}, api: () => new Promise(r => { resolve = r; }), toast() {}, refresh() {} });
  vm.runInContext(code, ctx); ctx.resetPass(1, 'first'); elements.resetPassword.value = 'first password';
  const pending = elements.resetForm.events.submit({ preventDefault() {} });
  elements.resetCancel.events.click(); ctx.resetPass(2, 'second'); elements.resetPassword.value = 'second password';
  resolve({ ok: true }); await pending;
  assert.equal(elements.resetDialog.open, true); assert.equal(elements.resetUserName.textContent, 'second'); assert.equal(elements.resetPassword.value, 'second password');
});
