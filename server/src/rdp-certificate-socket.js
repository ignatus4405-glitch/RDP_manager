'use strict';
const tls = require('node:tls');
const { normalizeRdpEndpoint } = require('./rdp-certificate-pins');
const { evaluateRdpCertificate } = require('./rdp-certificate-policy');

// Evaluates the peer certificate from the *actual established socket*, not a
// separate probe. The caller must run this before sending the RDCleanPath reply
// or relaying ANY client bytes, and destroy the socket on every non-accept.
// Gateway enforcement must precede the RDCleanPath response and relay.
function evaluateRdpSocket({ socket, host, port, pin = null, now = Date.now() }) {
  try {
    if (!(socket instanceof tls.TLSSocket) || socket.destroyed || socket.connecting || socket.secureConnecting || typeof socket.getPeerCertificate !== 'function') {
      return { decision: 'reject', reason: 'socket_unavailable' };
    }
    const target = normalizeRdpEndpoint(host, port);
    const peer = socket.getPeerCertificate(true);
    if (!peer || !Buffer.isBuffer(peer.raw) || peer.raw.length === 0) return { decision: 'reject', reason: 'invalid_certificate' };
    if (pin != null) {
      const previous = normalizeRdpEndpoint(pin.host, pin.port);
      if (target.host !== previous.host || target.port !== previous.port) {
        const fresh = evaluateRdpCertificate({raw: peer.raw, authorized: false, authorizationError: socket.authorizationError, now});
        return { decision: 'reject', reason: 'target_changed', fingerprint: fresh.fingerprint, previousFingerprint: pin.fingerprint };
      }
    }
    // CA validation and host identity must both succeed for automatic trust.
    // tls.connect with a manually supplied socket may omit servername for IPs;
    // do not rely on that option alone for hostname verification.
    let authorized = socket.authorized === true;
    let authorizationError = socket.authorizationError;
    if (authorized && tls.checkServerIdentity(target.host, peer)) {
      authorized = false;
      authorizationError = 'HOSTNAME_MISMATCH';
    }
    return evaluateRdpCertificate({raw: peer.raw, authorized, authorizationError, pin: pin?.fingerprint, now});
  } catch {
    return { decision: 'reject', reason: 'socket_verification_failed' };
  }
}
module.exports = { evaluateRdpSocket };
