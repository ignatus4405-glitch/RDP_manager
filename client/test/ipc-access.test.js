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

test('file URL serialization differences are safe, but another document or query is refused', () => {
  const { isExpectedDocument }=require('../ipc-access');
  const file=path.join(__dirname, 'RUNNER~1', 'page.html');
  const url=pathToFileURL(file).href;
  assert.equal(isExpectedDocument(url,file),true);
  assert.equal(isExpectedDocument(url.replace(/%7E/gi,'~'),file),true);
  assert.equal(isExpectedDocument(url+'?other=1',file),false);
  assert.equal(isExpectedDocument(url+'#fragment',file),false);
  assert.equal(isExpectedDocument('https://example.test/page.html',file),false);
  assert.equal(isExpectedDocument(pathToFileURL(path.join(__dirname,'other.html')).href,file),false);
});

test('external launch accepts only validated structured parameters', () => {
  const {validateLaunchConnection}=require('../ipc-access');
  assert.deepEqual(validateLaunchConnection({type:'rdp',address:' server ',username:'alice',port:3390}),{type:'rdp',address:'server',name:'server',username:'alice',port:3390});
  assert.equal(validateLaunchConnection({type:'anydesk',address:'123'}).port,3389);
  for(const value of [null,{},[],{type:'rdp',address:'x',port:'3389'},{type:'rdp',address:'x',port:65536},{type:'rdp',address:'x\n/y'},{type:'rdp',address:'x',username:{}},{type:'web',address:'x'}]) assert.throws(()=>validateLaunchConnection(value));
});
