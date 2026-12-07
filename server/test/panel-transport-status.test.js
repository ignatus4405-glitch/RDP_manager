'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '../web/index.html'), 'utf8');
const script = fs.readFileSync(path.join(__dirname, '../web/admin.js'), 'utf8');
const statusScript = script.slice(0, script.indexOf('let token'));

test('admin panel reports browser-side HTTP and HTTPS without trusting proxy headers', () => {
  for (const [protocol, kind, text] of [
    ['http:', 'http', /не шифруется/], ['https:', 'https', /сертификат/], ['file:', 'unknown', /Не удалось определить/],
  ]) {
    const status = { dataset: {}, textContent: '' };
    vm.runInNewContext(statusScript, { document: { getElementById: () => status }, window: { location: { protocol } } });
    assert.equal(status.dataset.kind, kind); assert.match(status.textContent, text);
  }
  assert.match(html, /id="transportStatus"[^>]*role="status"/);
  assert.ok(html.indexOf('id="transportStatus"') < html.indexOf('id="loginView"'));
});
