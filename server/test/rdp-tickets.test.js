'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createTicketStore } = require('../src/rdp-tickets');

test('tickets expire, are single-use, bind to a peer and have bounded capacity', () => {
  let time = 0; const store = createTicketStore({ now: () => time, ttl: 30000, capacity: 2 });
  const one = store.issue({ ip: 'ip1', userId: 1, connectionId: 12 });
  const two = store.issue({ ip: 'ip2', userId: 2, connectionId: 13 });
  assert.equal(store.issue({ ip: 'ip3' }), null);
  assert.equal(store.consume(one, 'wrong'), null);
  assert.equal(store.consume(one, 'ip1'), null);
  assert.equal(store.consume(two, 'ip2').connectionId, 13);
  assert.equal(store.consume(two, 'ip2'), null);
  const three = store.issue({ ip: 'ip3' }); time = 30000;
  assert.equal(store.consume(three, 'ip3'), null);
  assert.ok(store.issue({ ip: 'ip4' }));
});


test('ticket binds exact origin including opaque and absent origins, consuming failures', () => {
  const store = createTicketStore();
  for (const origin of ['https://example.com', 'http://localhost:8080', 'null', null]) {
    const ticket=store.issue({ip:'peer',origin});
    assert.ok(store.consume(ticket,'peer',origin));
    const other=store.issue({ip:'peer',origin});
    assert.equal(store.consume(other,'peer',origin===null?'null':null),null);
    assert.equal(store.consume(other,'peer',origin),null);
  }
});
test('origin parser rejects duplicates and non-serialized origins', () => {
  const {requestOrigin}=require('../src/rdp-tickets');
  const request=(value, raw=value===undefined?[]:['Origin',value])=>({headers:value===undefined?{}:{origin:value},rawHeaders:raw});
  for(const value of ['null','file://','http://localhost:1234','https://example.com']) assert.deepEqual(requestOrigin(request(value)),{valid:true,origin:value});
  assert.deepEqual(requestOrigin(request()),{valid:true,origin:null});
  for(const value of ['https://example.com/','https://user@example.com','file://host', 'https://example.com, https://evil.test','']) assert.equal(requestOrigin(request(value)).valid,false);
  assert.equal(requestOrigin(request('null',['Origin','null','oRigin','null'])).valid,false);
});

test('Electron may redeem an originless ticket with file origin, not a web origin', () => {
  const store=createTicketStore();
  const ticket=store.issue({ip:'peer',origin:null});assert.ok(store.consume(ticket,'peer','file://'));
  const web=store.issue({ip:'peer',origin:'https://example.com'});assert.equal(store.consume(web,'peer','file://'),null);
});


test('browser origins require same host or an explicit allowlist entry', () => {
  const {parseAllowedOrigins,allowedRequestOrigin}=require('../src/rdp-tickets');
  const allowlist=parseAllowedOrigins('https://client.example, http://127.0.0.1:3000');
  const req={headers:{host:'manager.example:8720'}};
  for(const origin of [null,'null','file://','https://manager.example:8720','http://manager.example:8720','https://client.example']) assert.equal(allowedRequestOrigin(req,origin,allowlist),true);
  for(const origin of ['https://evil.example','https://manager.example:444','http://client.example']) assert.equal(allowedRequestOrigin(req,origin,allowlist),false);
  assert.equal(allowedRequestOrigin({headers:{host:'evil.example@manager.example:8720'}},'https://manager.example:8720',allowlist),false);
  for(const invalid of ['*','null','file://','https://client.example/path','https://client.example,']) assert.throws(()=>parseAllowedOrigins(invalid));
});
