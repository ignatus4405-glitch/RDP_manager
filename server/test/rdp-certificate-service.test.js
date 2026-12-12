'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRdpCertificateService, PROBE_X224 } = require('../src/rdp-certificate-service');

test('probe rechecks account and destination, closes socket, and never sends credentials', async () => {
  let user = {disabled:0, must_change_password:0, token_version:1};
  let target = {type:'rdp', host:'Node.Example.', port:3389};
  let resolveConnect, closed = 0, calls = 0;
  const socket = {destroy() { closed++; }};
  const trust = {inspect(ctx) { calls++; return {decision:'confirm', host:ctx.host, challenge:'challenge'}; }, confirm(ctx) { return {ok:true, host:ctx.host}; }};
  const service = createRdpCertificateService({lookupUser:() => user, lookupTarget:() => target, trust, maxConcurrent:1,
    connect(host, port, request) { assert.equal(host, 'node.example'); assert.equal(port, 3389); assert.deepEqual(request, PROBE_X224); return new Promise(resolve => {resolveConnect = resolve;}); }});
  const context = {userId:1, tokenVersion:1, connectionId:1, ip:'::1'};
  const pending = service.inspect(context);
  assert.equal((await service.inspect(context)).reason, 'probe_capacity');
  user = {...user, token_version:2}; resolveConnect({tlsSocket:socket});
  assert.equal((await pending).reason, 'unauthorized'); assert.equal(closed, 1); assert.equal(calls, 0);
  user = {...user, token_version:1};
  const pending2 = service.inspect(context); target = {...target, host:'changed.example'}; resolveConnect({tlsSocket:socket});
  assert.equal((await pending2).reason, 'target_changed'); assert.equal(closed, 2);
  target = {...target, host:'node.example'};
  const pending3 = service.inspect(context); resolveConnect({tlsSocket:socket});
  assert.equal((await pending3).decision, 'confirm'); assert.equal(closed, 3); assert.equal(calls, 1);
  assert.deepEqual(service.confirm(context, 'challenge'), {ok:true, host:'node.example'});
  user = {...user, disabled:1};
  assert.equal(service.confirm(context, 'challenge').reason, 'unauthorized');
  assert.equal((await service.inspect(context)).reason, 'unauthorized');
});

test('probe fails closed for invalid targets, connection errors and missing sockets', async () => {
  let target = {type:'ssh', host:'node', port:22};
  let mode = 'error';
  const service = createRdpCertificateService({lookupUser:() => ({token_version:0}), lookupTarget:() => target,
    connect:async () => { if (mode === 'error') throw new Error('secret error'); return {}; }, trust:{inspect(){throw new Error('not called');}}});
  const context = {userId:1, tokenVersion:0, connectionId:1, ip:'peer'};
  assert.equal((await service.inspect(context)).reason, 'target_unavailable');
  target = {type:'rdp', host:'node', port:3389};
  assert.deepEqual(await service.inspect(context), {decision:'reject', reason:'probe_failed'});
  mode = 'no-socket'; assert.equal((await service.inspect(context)).reason, 'probe_failed');
});

test('probe rechecks the specific session after async negotiation', async () => {
  let valid = true, resolveConnect, inspected = false, closed = false;
  const service = createRdpCertificateService({
    lookupUser:() => ({token_version:0}), lookupTarget:() => ({type:'rdp',host:'server',port:3389}),
    validSession:(user, version, session) => valid && user === 1 && version === 0 && session === 'sid',
    connect:() => new Promise(resolve => { resolveConnect = resolve; }),
    trust:{inspect() { inspected = true; }, confirm() { return {ok:true}; }},
  });
  const ctx = {userId:1, tokenVersion:0, sessionId:'sid', connectionId:2, ip:'::1'};
  const pending = service.inspect(ctx);
  valid = false; resolveConnect({tlsSocket:{destroy() { closed = true; }}});
  assert.equal((await pending).reason, 'unauthorized'); assert.equal(closed, true); assert.equal(inspected, false);
  assert.equal(service.confirm(ctx, 'challenge').reason, 'unauthorized');
});
