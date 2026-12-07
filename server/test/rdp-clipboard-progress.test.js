'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {interpretProgressProbe} = require('./integration/windows-rdp-clipboard-progress-result');

test('Explorer progress probe reports only observed operation windows as positive', () => {
  assert.deepEqual(interpretProgressProbe('\uFEFFexplorer=True;operation=True;progressbar=False;samples=15\r\n'), {
    explorer:true, operation:true, progressbar:false, samples:15, outcome:'observed',
  });
  assert.equal(interpretProgressProbe('explorer=True;operation=False;progressbar=False;samples=50').outcome, 'inconclusive');
  assert.equal(interpretProgressProbe('explorer=False;operation=True;progressbar=True;samples=10').outcome, 'inconclusive');
  assert.equal(interpretProgressProbe('explorer=True;operation=True;progressbar=True;samples=0').outcome, 'inconclusive');
});

test('Explorer progress probe fails closed on malformed or inconsistent results', () => {
  for (const invalid of ['', 'explorer=True;operation=False;progressbar=True;samples=2',
    'explorer=True;operation=True;progressbar=True;samples=-1',
    'explorer=True;operation=True;progressbar=True;samples=999999999999999999999']) {
    assert.throws(() => interpretProgressProbe(invalid));
  }
});
