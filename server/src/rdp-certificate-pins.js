'use strict';
const net = require('node:net');
const { domainToASCII } = require('node:url');
const { normalizeFingerprint } = require('./rdp-certificate-policy');

function normalizeRdpEndpoint(host, port) {
  if (typeof host !== 'string' || host.trim() !== host || !host || host.includes('%')) throw new TypeError('Invalid host');
  const trimmed = host.replace(/\.$/, '').toLowerCase();
  const canonical = net.isIP(trimmed) ? trimmed : domainToASCII(trimmed);
  if (!canonical || canonical.length > 253 || /[\s/\\:@\[\]]/.test(canonical)) {
    // Colons are valid only for an IPv6 literal.
    if (net.isIP(canonical) !== 6) throw new TypeError('Invalid host');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError('Invalid port');
  return { host: canonical, port };
}

// Each user's decision belongs to a particular connection AND destination.
// This module does not issue confirmations, inspect a network connection, or
// enforce the stored pin: the gateway must still do all three.
function createRdpCertificatePins(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS rdp_certificate_pins (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    connection_id INTEGER NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
    host TEXT NOT NULL,
    port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535),
    fingerprint TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY(user_id, connection_id)
  )`);
  const get = db.prepare('SELECT host, port, fingerprint FROM rdp_certificate_pins WHERE user_id = ? AND connection_id = ?');
  const insert = db.prepare('INSERT OR IGNORE INTO rdp_certificate_pins(user_id, connection_id, host, port, fingerprint) VALUES (?, ?, ?, ?, ?)');
  const replace = db.prepare(`UPDATE rdp_certificate_pins SET host = ?, port = ?, fingerprint = ?, updated_at = datetime('now')
    WHERE user_id = ? AND connection_id = ? AND host = ? AND port = ? AND fingerprint = ?`);
  function validateId(value) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError('Invalid identifier');
    return value;
  }
  function lookup(userId, connectionId) {
    return get.get(validateId(userId), validateId(connectionId)) || null;
  }
  // expected=null means first trust; otherwise exact old state is required.
  // Caller must ensure both old state and new fingerprint were explicitly
  // confirmed by the user in a bounded, single-use confirmation flow.
  function confirm({ userId, connectionId, host, port, fingerprint, expected }) {
    validateId(userId); validateId(connectionId);
    const target = normalizeRdpEndpoint(host, port), value = normalizeFingerprint(fingerprint);
    if (!value) throw new TypeError('Invalid fingerprint');
    if (expected === null) return insert.run(userId, connectionId, target.host, target.port, value).changes === 1;
    if (!expected || typeof expected !== 'object') throw new TypeError('Previous pin required');
    const previous = normalizeRdpEndpoint(expected.host, expected.port), previousFingerprint = normalizeFingerprint(expected.fingerprint);
    if (!previousFingerprint) throw new TypeError('Invalid previous fingerprint');
    return replace.run(target.host, target.port, value, userId, connectionId, previous.host, previous.port, previousFingerprint).changes === 1;
  }
  return { lookup, confirm };
}
module.exports = { createRdpCertificatePins, normalizeRdpEndpoint };
