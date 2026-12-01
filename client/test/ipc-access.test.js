'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const { requireWindowFrame } = require('../ipc-access');

test('only the expected window, document and top-level frame can access IPC', () => {
  const file = path.join(__dirname, '../renderer/server-manager.html');
  const frame = { url: pathToFileURL(file).href };
  const contents = { mainFrame: frame };
  const window = { webContents: contents, isDestroyed: () => false };
  const event = { sender: contents, senderFrame: frame };
  assert.doesNotThrow(() => requireWindowFrame(event, window, file));
  assert.throws(() => requireWindowFrame({ ...event, sender: {} }, window, file));
  assert.throws(() => requireWindowFrame({ ...event, senderFrame: { url: frame.url } }, window, file));
  frame.url = 'https://example.com/';
  assert.throws(() => requireWindowFrame(event, window, file));
  assert.throws(() => requireWindowFrame(event, null, file));
  assert.throws(() => requireWindowFrame(event, { ...window, isDestroyed: () => true }, file));
});

test('local privileged windows deny remote navigation, redirects and new windows', () => {
  const { protectLocalWindow } = require('../ipc-access');
  const file = path.join(__dirname, '../renderer/index.html');
  const listeners = {}; let openHandler;
  const contents = {on(name, cb) {listeners[name] = cb;}, setWindowOpenHandler(cb) {openHandler = cb;}};
  protectLocalWindow({webContents:contents}, file);
  assert.deepEqual(openHandler({url:'https://evil.invalid'}), {action:'deny'});
  for (const type of ['will-navigate', 'will-redirect']) {
    let prevented=false; const event={preventDefault() { prevented=true; }};
    listeners[type](event, pathToFileURL(file).href); assert.equal(prevented,false);
    listeners[type](event, 'https://evil.invalid/'); assert.equal(prevented,true);
  }
});
