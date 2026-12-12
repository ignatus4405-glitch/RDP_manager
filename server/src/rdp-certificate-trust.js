'use strict';
const { normalizeRdpEndpoint } = require('./rdp-certificate-pins');
const { evaluateRdpSocket } = require('./rdp-certificate-socket');

// Coordinates review and pinning, but does not register routes or relay data.
// The adapter must authenticate the caller, resolve host/port from the current
// connection record and call inspect again on the actual relay socket.
function createRdpCertificateTrust({ pins, confirmations, evaluate = evaluateRdpSocket }) {
  if (!pins || !confirmations || typeof evaluate !== 'function') throw new TypeError('Trust dependencies required');
  function inspect({ socket, userId, tokenVersion, sessionId, connectionId, host, port, ip }) {
    const target = normalizeRdpEndpoint(host, port);
    const previous = pins.lookup(userId, connectionId);
    const result = evaluate({ socket, ...target, pin: previous });
    if (result.decision === 'accept') return { decision: 'accept', reason: result.reason, fingerprint: result.fingerprint };
    // An existing pin overrides CA trust. For a new certificate, first ensure
    // it is either validly CA-trusted or genuinely self-signed; expired and
    // other TLS failures are never transformed into confirmation prompts.
    if (result.decision !== 'confirm' && result.reason !== 'certificate_changed' && result.reason !== 'target_changed') return result;
    const candidate = previous ? evaluate({socket, ...target, pin: null}) : result;
    if (candidate.decision !== 'accept' && candidate.decision !== 'confirm') return candidate;
    const challenge = confirmations.issue({ userId, tokenVersion, sessionId, connectionId, ...target, fingerprint:candidate.fingerprint, previous, ip });
    if (!challenge) return { decision: 'reject', reason: 'confirmation_capacity' };
    return { decision: 'confirm', reason: previous ? result.reason : 'self_signed', fingerprint:candidate.fingerprint,
      previousFingerprint: previous?.fingerprint || null, previousHost: previous?.host || null,
      previousPort: previous?.port || null, host:target.host, port:target.port, challenge };
  }
  function confirm({ challenge, userId, tokenVersion, sessionId, connectionId, host, port, ip }) {
    // Consume even on a bad or changed target; old approval cannot be retried.
    const record = confirmations.consume(challenge, { userId, tokenVersion, sessionId, connectionId, ip });
    if (!record) return { ok:false, reason:'challenge_invalid' };
    let target;
    try { target = normalizeRdpEndpoint(host, port); } catch { return {ok:false, reason:'target_changed'}; }
    if (target.host !== record.host || target.port !== record.port) return {ok:false, reason:'target_changed'};
    const saved = pins.confirm({userId, connectionId, ...target, fingerprint:record.fingerprint, expected:record.previous});
    return saved ? { ok:true } : { ok:false, reason:'pin_changed' };
  }
  return { inspect, confirm };
}
module.exports = { createRdpCertificateTrust };
