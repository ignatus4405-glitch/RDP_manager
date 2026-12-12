'use strict';
const { normalizeRdpEndpoint } = require('./rdp-certificate-pins');

// RDP negotiation without credentials: TPKT + X.224 CR + RDP negotiation
// request for TLS / CredSSP. Never put a login, password or cookie here.
const PROBE_X224 = Buffer.from('030000130ee000000000000100080003000000', 'hex');

// A request adapter must authenticate every call and derive user/token/peer
// from the server-side session, never from JSON. The service re-resolves both
// the account and the selected DB connection after asynchronous network I/O.
function createRdpCertificateService({ lookupUser, lookupTarget, connect, trust, validSession = () => true, maxConcurrent = 8 }) {
  if (typeof validSession !== 'function' || typeof lookupUser !== 'function' || typeof lookupTarget !== 'function' || typeof connect !== 'function' || !trust ||
      !Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw new TypeError('Invalid certificate service dependencies');
  let active = 0;
  function validIdentity(ctx) {
    if (!ctx || !Number.isSafeInteger(ctx.userId) || ctx.userId < 1 || !Number.isSafeInteger(ctx.tokenVersion) || ctx.tokenVersion < 0 ||
        !Number.isSafeInteger(ctx.connectionId) || ctx.connectionId < 1 || typeof ctx.ip !== 'string' || !ctx.ip) return false;
    const user = lookupUser(ctx.userId);
    return !!user && !user.disabled && !user.must_change_password && user.token_version === ctx.tokenVersion && validSession(ctx.userId, ctx.tokenVersion, ctx.sessionId);
  }
  function currentTarget(ctx) {
    const row = lookupTarget(ctx.connectionId);
    if (!row || row.type !== 'rdp') return null;
    try { return normalizeRdpEndpoint(row.host, row.port); } catch { return null; }
  }
  async function inspect(ctx) {
    if (!validIdentity(ctx)) return {decision:'reject', reason:'unauthorized'};
    const target = currentTarget(ctx);
    if (!target) return {decision:'reject', reason:'target_unavailable'};
    if (active >= maxConcurrent) return {decision:'reject', reason:'probe_capacity'};
    active++;
    let socket;
    try {
      const result = await connect(target.host, target.port, Buffer.from(PROBE_X224));
      socket = result?.tlsSocket;
      if (!socket) return {decision:'reject', reason:'probe_failed'};
      if (!validIdentity(ctx)) return {decision:'reject', reason:'unauthorized'};
      const refreshed = currentTarget(ctx);
      if (!refreshed || refreshed.host !== target.host || refreshed.port !== target.port) return {decision:'reject', reason:'target_changed'};
      return trust.inspect({...ctx, ...target, socket});
    } catch {
      return {decision:'reject', reason:'probe_failed'};
    } finally {
      if (socket && typeof socket.destroy === 'function') socket.destroy();
      active--;
    }
  }
  function confirm(ctx, challenge) {
    if (!validIdentity(ctx)) return {ok:false, reason:'unauthorized'};
    const target = currentTarget(ctx);
    if (!target) return {ok:false, reason:'target_unavailable'};
    return trust.confirm({...ctx, ...target, challenge});
  }
  return { inspect, confirm };
}
module.exports = { createRdpCertificateService, PROBE_X224 };
