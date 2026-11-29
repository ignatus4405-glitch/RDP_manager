'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createLoginAlerts } = require('../src/login-alerts');

test('login alerts count failures and rejected attempts over a bounded window', () => {
  let time = 0; const alerts = createLoginAlerts({ now: () => time, minutes: 15 });
  alerts.record('failed', { username: 'first', ip: '::ffff:127.0.0.1' }); alerts.record('failed', { username: 'second', ip: '2001:db8::1' }); alerts.record('blocked', { username: 'other', ip: 'bad' });
  assert.deepEqual(alerts.snapshot(), { failed: 2, blocked: 1, windowMinutes: 15, events: [{ kind: 'blocked', at: 0, username: 'other', ip: 'неизвестен' }, { kind: 'failed', at: 0, username: 'second', ip: '2001:db8::1' }, { kind: 'failed', at: 0, username: 'first', ip: '127.0.0.1' }] });
  time = 14 * 60000; assert.equal(alerts.snapshot().failed, 2);
  time = 15 * 60000; assert.deepEqual(alerts.snapshot(), { failed: 0, blocked: 0, windowMinutes: 15, events: [] });
  assert.throws(() => alerts.record('private-password'));
});


test('attempts are bounded, sanitized, independent of callers and expire', () => {
  let time = 1000; const alerts = createLoginAlerts({ now: () => time, maxEvents: 2 });
  alerts.record('failed', { username: 'old', ip: '127.0.0.1' });
  alerts.record('failed', { username: 'user\n\u202ehidden', ip: 'not an ip' });
  alerts.record('blocked', { username: '<script>', ip: '::1' });
  const result = alerts.snapshot(); assert.equal(result.failed, 2); assert.equal(result.events.length, 2);
  assert.equal(result.events[0].username, '<script>'); assert.equal(result.events[0].ip, '::1');
  assert.equal(result.events[1].username, 'user��hidden'); assert.equal(result.events[1].ip, 'неизвестен');
  result.events[0].username = 'modified'; assert.equal(alerts.snapshot().events[0].username, '<script>');
  time += 15 * 60000; assert.equal(alerts.snapshot().events.length, 0);
});
