'use strict';
const { randomBytes } = require('node:crypto');
const { normalizeFingerprint } = require('./rdp-certificate-policy');

// In-memory short-lived confirmation challenges. The caller MUST create them
// only after inspecting an actual TLS peer and MUST re-check current user and
// connection records at consumption. A challenge is never proof that a later
// socket has the same certificate; the relay must compare it independently.
function createCertificateConfirmations({ ttl = 60000, capacity = 256, now = Date.now } = {}) {
  if (!Number.isSafeInteger(ttl) || ttl <= 0 || !Number.isSafeInteger(capacity) || capacity <= 0 || typeof now !== 'function') throw new TypeError('Invalid challenge configuration');
  const entries = new Map();
  function clean(time) {
    for (const [token, record] of entries) if (record.expiresAt <= time) entries.delete(token);
  }
  function issue({ userId, tokenVersion, sessionId, connectionId, host, port, fingerprint, previous, ip }) {
    if (!Number.isSafeInteger(userId) || userId < 1 || !Number.isSafeInteger(tokenVersion) || tokenVersion < 0 ||
        !Number.isSafeInteger(connectionId) || connectionId < 1 || typeof host !== 'string' || !host || host.length > 253 ||
        !Number.isInteger(port) || port < 1 || port > 65535 || typeof ip !== 'string' || !ip || ip.length > 128) throw new TypeError('Invalid challenge binding');
    const current = normalizeFingerprint(fingerprint);
    if (!current) throw new TypeError('Invalid fingerprint');
    let expected = null;
    if (previous !== null) {
      if (!previous || typeof previous.host !== 'string' || !previous.host || previous.host.length > 253 ||
          !Number.isInteger(previous.port) || previous.port < 1 || previous.port > 65535) throw new TypeError('Invalid prior pin');
      const old = normalizeFingerprint(previous.fingerprint);
      if (!old) throw new TypeError('Invalid prior fingerprint');
      expected = { host: previous.host, port: previous.port, fingerprint: old };
    }
    const time = now(); clean(time);
    if (entries.size >= capacity) return null;
    let token;
    do { token = randomBytes(32).toString('base64url'); } while (entries.has(token));
    entries.set(token, { userId, tokenVersion, sessionId: sessionId ?? null, connectionId, host, port, fingerprint: current, previous: expected, ip, expiresAt: time + ttl });
    return token;
  }
  function consume(token, { userId, tokenVersion, sessionId, connectionId, ip }) {
    if (typeof token !== 'string' || token.length > 128) return null;
    const entry = entries.get(token);
    if (!entry) return null;
    // Even a binding mismatch consumes the challenge to prevent retries.
    entries.delete(token);
    if (entry.expiresAt <= now() || entry.userId !== userId || entry.tokenVersion !== tokenVersion || entry.sessionId !== (sessionId ?? null) || entry.connectionId !== connectionId || entry.ip !== ip) return null;
    const { ip: _ip, expiresAt: _expiresAt, ...result } = entry;
    return result;
  }
  return { issue, consume };
}
module.exports = { createCertificateConfirmations };
