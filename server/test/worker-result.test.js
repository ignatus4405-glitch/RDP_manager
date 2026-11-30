'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { workerResult, workerReady } = require('./helpers/worker-result');

test('a worker result delivered after exit is accepted when IPC closes', async () => {
  const child = new EventEmitter(); const result = workerResult(child); const ready = workerReady(child);
  child.emit('message', 'ready'); await ready;
  child.emit('exit', 0, null); child.emit('message', { result: null }); child.emit('close', 0, null);
  assert.deepEqual(await result, {result:null});
});
test('a worker that closes without a result or fails is rejected', async () => {
  for (const [code, send] of [[0, false], [1, true]]) {
    const child = new EventEmitter(); const result = workerResult(child);
    if (send) child.emit('message', {result:'sent'});
    child.emit('close', code, null);
    await assert.rejects(result, /worker closed/);
  }
});
test('a worker closing before ready rejects the readiness wait', async () => {
  const child = new EventEmitter(); const ready = workerReady(child);
  child.emit('close', 1, null); await assert.rejects(ready, /before ready/);
});
