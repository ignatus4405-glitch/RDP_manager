'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { passwordPolicyError } = require('../src/password-policy');

test('password policy rejects short, common, whitespace and username matches', () => {
  for (const value of ['short', 'admin123', 'Password1234', '  PASSWORDPASSWORD  ', '            ', '123456789012']) assert.ok(passwordPolicyError(value, 'other'), value);
  assert.match(passwordPolicyError('LongUsername12', 'longusername12'), /логином/);
  assert.match(passwordPolicyError('x'.repeat(1025), 'user'), /1024/);
});
test('password policy accepts long phrases and counts Unicode characters', () => {
  for (const value of ['четыре зелёных кота', 'correct horse battery staple', 'Привет мир !', '😀'.repeat(12)]) assert.equal(passwordPolicyError(value, 'user'), null);
  assert.ok(passwordPolicyError('😀'.repeat(11), 'user'));
});
