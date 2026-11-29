'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const strength = require('../renderer/password-strength');

test('password hint responds to length and never blocks long phrases', () => {
  let listener;
  const input = { value: '', addEventListener(event, cb) { assert.equal(event, 'input'); listener = cb; } };
  const output = { textContent: '' };
  strength.bind(input, output); assert.match(output.textContent, /Оценка сложности/);
  input.value = 'short'; listener(); assert.match(output.textContent, /короткий/);
  input.value = 'одна длинная фраза с пробелами'; listener(); assert.match(output.textContent, /фраза/);
  input.value = 'a'.repeat(12); listener(); assert.match(output.textContent, /слабый/);
});
test('desktop and admin panel use the same local password hint implementation', () => {
  const a = fs.readFileSync(path.join(__dirname, '../renderer/password-strength.js'), 'utf8');
  const b = fs.readFileSync(path.join(__dirname, '../../server/web/password-strength.js'), 'utf8');
  assert.equal(a, b);
  const html = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
  assert.match(html, /password-strength\.js/); assert.match(html, /id="requiredPasswordHint"/); assert.match(html, /id="newPasswordHint"/);
});
