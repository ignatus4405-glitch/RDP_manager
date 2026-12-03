'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createRequire} = require('node:module');

test('build dependencies receive compatible minimatch APIs after security overrides', () => {
  const from = name => createRequire(require.resolve(name));
  for (const name of ['app-builder-lib', '@electron/universal']) {
    const req = from(name);
    const mm = req('minimatch');
    assert.equal(typeof mm.Minimatch, 'function');
    assert.equal(typeof mm.minimatch, 'function');
    assert.equal(req('minimatch/package.json').version, '11.0.8');
    assert.equal(mm.minimatch('dir/example.js', '**/*.js', {dot:true}), true);
  }
  for (const name of ['glob', 'dir-compare']) {
    const req = from(name);
    assert.equal(req('minimatch/package.json').version, '3.1.5');
    assert.equal(typeof req('minimatch'), 'function');
    assert.equal(req('minimatch')('file.js', '*.js'), true);
  }
});
