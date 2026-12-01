'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createRdpCertificatePins } = require('../src/rdp-certificate-pins');

test('pins are per user and connection, bound to host/port and updated with compare-and-swap', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec('PRAGMA foreign_keys=ON; CREATE TABLE users(id INTEGER PRIMARY KEY); CREATE TABLE connections(id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1),(2); INSERT INTO connections VALUES (1),(2);');
  const pins = createRdpCertificatePins(db);
  const fp = 'aa'.repeat(32), changed = 'BB'.repeat(32);
  const request = {userId:1, connectionId:1, host:'Example.COM.', port:3389, fingerprint:fp, expected:null};
  assert.equal(pins.lookup(1, 1), null);
  assert.equal(pins.confirm(request), true);
  assert.equal(pins.confirm(request), false);
  const previous = pins.lookup(1, 1);
  assert.equal(previous.host, 'example.com'); assert.equal(previous.port, 3389);
  assert.equal(pins.lookup(2, 1), null); assert.equal(pins.lookup(1, 2), null);
  assert.equal(pins.confirm({...request, fingerprint:changed, expected:previous}), true);
  assert.equal(pins.confirm({...request, fingerprint:fp, expected:previous}), false);
  assert.equal(pins.lookup(1, 1).fingerprint, 'BB:'.repeat(31) + 'BB');
  assert.throws(() => pins.confirm({...request, connectionId:2, fingerprint:'not-a-hash'}));
  assert.throws(() => pins.confirm({...request, connectionId:2, host:'host:3389'}));
  assert.throws(() => pins.confirm({...request, connectionId:2, port:0}));
  assert.throws(() => pins.confirm({...request, connectionId:2, expected:undefined}));
  assert.throws(() => pins.confirm({...request, userId:999}));
  db.exec('DELETE FROM connections WHERE id=1'); assert.equal(pins.lookup(1, 1), null);
});

test('pins persist across database connections and stale approvals cannot overwrite newer decisions', t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-pins-'));
  const file = path.join(dir, 'db.sqlite');
  const first = new DatabaseSync(file), second = new DatabaseSync(file);
  t.after(() => { first.close(); second.close(); fs.rmSync(dir, {recursive:true, force:true}); });
  first.exec('PRAGMA foreign_keys=ON; CREATE TABLE users(id INTEGER PRIMARY KEY); CREATE TABLE connections(id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1); INSERT INTO connections VALUES (1)');
  second.exec('PRAGMA foreign_keys=ON');
  const a = createRdpCertificatePins(first), b = createRdpCertificatePins(second);
  const base = {userId:1, connectionId:1, host:'srv.example', port:3389, fingerprint:'11'.repeat(32), expected:null};
  assert.equal(a.confirm(base), true);
  const old = b.lookup(1, 1);
  assert.equal(a.confirm({...base, fingerprint:'22'.repeat(32), expected:old}), true);
  assert.equal(b.confirm({...base, fingerprint:'33'.repeat(32), expected:old}), false);
  assert.equal(b.lookup(1, 1).fingerprint, '22:'.repeat(31)+'22');
});
