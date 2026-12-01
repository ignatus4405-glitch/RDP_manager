'use strict';

// Pure decision layer for the future RDP certificate-confirmation flow.
// It does not perform network I/O, store pins, or enable the gateway by itself.
const { createHash, X509Certificate } = require('node:crypto');

function certificateFingerprint(raw) {
  if (!Buffer.isBuffer(raw) || raw.length === 0) throw new TypeError('Certificate bytes required');
  return createHash('sha256').update(raw).digest('hex').toUpperCase().match(/../g).join(':');
}
function normalizeFingerprint(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/:/g, '').toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(normalized)) return null;
  return normalized.match(/../g).join(':');
}

/**
 * An existing pin always takes precedence over CA validation: a changed
 * certificate must not silently become trusted even if its CA is valid.
 * Self-signed approval is restricted to cryptographically self-signed leaves
 * with a valid validity interval. Other TLS errors are never downgraded.
 * Caller must bind the pin to the connection ID AND normalized host/port and
 * compare the certificate of the *same* socket immediately before relay.
 */
function evaluateRdpCertificate({ raw, authorized, authorizationError, pin, now = Date.now() }) {
  let cert, fingerprint;
  try { cert = new X509Certificate(raw); fingerprint = certificateFingerprint(raw); }
  catch { return { decision: 'reject', reason: 'invalid_certificate' }; }
  const validFrom = Date.parse(cert.validFrom), validTo = Date.parse(cert.validTo);
  if (!Number.isFinite(now) || !Number.isFinite(validFrom) || !Number.isFinite(validTo) || now < validFrom || now > validTo) {
    return { decision: 'reject', reason: 'certificate_expired_or_not_yet_valid', fingerprint };
  }
  if (pin != null) {
    const trusted = normalizeFingerprint(pin);
    if (!trusted) return { decision: 'reject', reason: 'invalid_pin', fingerprint };
    if (trusted !== fingerprint) return { decision: 'reject', reason: 'certificate_changed', fingerprint, previousFingerprint: trusted };
    return { decision: 'accept', reason: 'pinned', fingerprint };
  }
  if (authorized === true) return { decision: 'accept', reason: 'trusted_ca', fingerprint };
  if (authorizationError === 'DEPTH_ZERO_SELF_SIGNED_CERT') {
    try {
      // checkIssued requires CA signing permissions and rejects ordinary RDP
      // leaf certificates without keyCertSign. Verify the self-signature directly.
      if (cert.subject === cert.issuer && cert.verify(cert.publicKey)) return { decision: 'confirm', reason: 'self_signed', fingerprint };
    } catch { /* fail closed */ }
  }
  return { decision: 'reject', reason: 'untrusted_certificate', fingerprint };
}
module.exports = { certificateFingerprint, normalizeFingerprint, evaluateRdpCertificate };
