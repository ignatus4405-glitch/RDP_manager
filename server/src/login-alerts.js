'use strict';
const { isIP } = require('node:net');
function makeLoginEvent(kind, username, ip, at = Date.now()) {
  const safeUsername = Array.from(String(username ?? '')).slice(0, 100).join('').replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '�');
  const normalizedIp = String(ip ?? '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
  return { kind, at, username: safeUsername, ip: isIP(normalizedIp) ? normalizedIp : 'неизвестен' };
}
// Recent details stay in this process only, are bounded and expire. Never
// retain password, request body, proxy headers or the raw request object.
function createLoginAlerts({ now = Date.now, minutes = 15, maxEvents = 100 } = {}) {
  const buckets = new Map();
  const events = [];
  function sweep(time) {
    const minute = Math.floor(time / 60000);
    for (const key of buckets.keys()) if (key < minute - minutes + 1 || key > minute) buckets.delete(key);
    while (events.length && (events[0].at <= time - minutes * 60000 || events[0].at > time)) events.shift();
  }
  function record(kind, { username = '', ip = '' } = {}) {
    if (!['failed', 'blocked'].includes(kind)) throw new Error('Unknown login alert type');
    const time = now(); sweep(time);
    const minute = Math.floor(time / 60000);
    const bucket = buckets.get(minute) || { failed: 0, blocked: 0 };
    bucket[kind] = Math.min(Number.MAX_SAFE_INTEGER, bucket[kind] + 1); buckets.set(minute, bucket);
    events.push(makeLoginEvent(kind, username, ip, time));
    if (events.length > maxEvents) events.shift();
  }
  function snapshot() {
    sweep(now());
    const total = { failed: 0, blocked: 0, windowMinutes: minutes, events: events.slice().reverse().map(event => ({ ...event })) };
    for (const bucket of buckets.values()) { total.failed += bucket.failed; total.blocked += bucket.blocked; }
    return total;
  }
  return { record, snapshot };
}
module.exports = { makeLoginEvent, createLoginAlerts, loginAlerts: createLoginAlerts() };
