'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { safeRequestPath } = require('../src/request-log');

test('request logs use fixed route names without queries or untrusted path values', () => {
  assert.equal(safeRequestPath('/api/connections?token=secret&password=test'), '/api/connections');
  assert.equal(safeRequestPath('/api/documents?search=private'), '/api/documents');
  assert.equal(safeRequestPath('/api/connections/123/secret?ticket=secret'), '/api/connections/:id/secret');
  assert.equal(safeRequestPath('/api/users/8/reset-password'), '/api/users/:id/reset-password');
  for (const url of ['/api/a\nforged?ticket=secret', '/api/users/password', '/api/%70assword', '/' + 'a'.repeat(3000)]) assert.equal(safeRequestPath(url), '/api/[other]');
});
