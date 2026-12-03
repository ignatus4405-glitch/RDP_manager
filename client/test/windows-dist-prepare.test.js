'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {quote, prepare} = require('../scripts/prepare-windows-dist');

test('Windows build paths are quoted and unsafe command expansions are rejected', () => {
  assert.equal(quote('C:\\Program Files\\Project\\file.cpp'), '"C:\\Program Files\\Project\\file.cpp"');
  for (const value of ['a%b', 'a"b', 'a\nb', null]) assert.throws(() => quote(value));
});
test('Windows build preparation is a no-op on other platforms', {skip: process.platform === 'win32'}, () => {
  assert.doesNotThrow(() => prepare());
});
