'use strict';
// Main-process identity anchor for a managed session. This module is not wired
// into IPC yet: the integration must forbid rebinding/clearing while locked,
// and must never let the lock renderer supply the identity or receive a token.
function createLockIdentity({fetch}) {
  if (typeof fetch !== 'function') throw new TypeError('Invalid fetch');
  let identity = null, revision = 0, accessRevision = 0, policyTokenRevision = 0, busy = false, accessToken = null, logoutPending = false, revoked = false;
  const request = {credentials:'omit', cache:'no-store', redirect:'error'};
  const sessionId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
  const token = value => typeof value === 'string' && value.length > 0 && value.length <= 16384 && !/[\r\n]/.test(value);
  function serverUrl(value) {
    if (typeof value !== 'string' || value.length > 2048) throw new TypeError('Invalid server');
    const u = new URL(value);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw new TypeError('Invalid server');
    return u.href.replace(/\/+$/, '');
  }
  function userValid(user) {
    return Number.isSafeInteger(user?.id) && user.id > 0 && typeof user.username === 'string' && user.username.length > 0 && user.username.length <= 100 && !user.disabled && !user.must_change_password;
  }
  async function me(server, accessToken) {
    const response = await fetch(server + '/api/me', {...request, signal:AbortSignal.timeout(8000), headers:{Authorization:'Bearer ' + accessToken}});
    if (!response.ok) return null;
    return response.json();
  }
  // The server, not the renderer, supplies both identity and session id.
  // A failed or superseded bind leaves no old identity installed.
  async function bind(server, candidateToken) {
    const version = ++revision; identity = null; accessToken = null; accessRevision++; revoked = false; logoutPending = false;
    let base;
    try {
      base = serverUrl(server);
      if (!token(candidateToken)) return false;
      const data = await me(base, candidateToken);
      if (version !== revision || !data || !sessionId(data.session_id) || !userValid(data.user)) return false;
      identity = Object.freeze({server:base, sessionId:data.session_id, userId:data.user.id, username:data.user.username});
      accessToken = candidateToken; accessRevision++;
      return true;
    } catch { return false; }
  }
  // Fetch policy with a bearer proven to belong to the bound session. A
  // renderer-provided timeout must never be able to weaken the server policy.
  async function readPolicy(candidateToken) {
    const current = identity, version = revision, tokenVersion = accessRevision;
    if (!current || !token(candidateToken) || logoutPending || revoked) return null;
    const policyRequest = ++policyTokenRevision;
    try {
      const verified = await me(current.server, candidateToken);
      if (version !== revision || identity !== current || !verified || verified.session_id !== current.sessionId || !userValid(verified.user) || verified.user.id !== current.userId || verified.user.username !== current.username) return null;
      const response = await fetch(current.server + '/api/security/lock-settings', {...request, signal:AbortSignal.timeout(8000), headers:{Authorization:'Bearer ' + candidateToken}});
      if (!response.ok) return null;
      const data = await response.json();
      if (version !== revision || identity !== current || logoutPending || revoked || !Number.isSafeInteger(data.idle_minutes) || data.idle_minutes < 1 || data.idle_minutes > 1440) return null;
      // A slow policy request must not replace a token obtained by a later
      // successful reauthentication or another newer policy request.
      if (accessRevision === tokenVersion && policyRequest === policyTokenRevision) accessToken = candidateToken;
      return data.idle_minutes;
    } catch { return null; }
  }
  function clear() { revision++; accessRevision++; identity = null; accessToken = null; revoked = false; logoutPending = false; }
  async function verify(password) {
    const current = identity, version = revision;
    if (!current || revoked || logoutPending) return {status:'expired'};
    if (busy) return {status:'busy'};
    if (typeof password !== 'string' || !password || password.length > 1024) return {status:'invalid'};
    busy = true;
    try {
      const response = await fetch(current.server + '/api/auth/reauth', {...request, method:'POST', signal:AbortSignal.timeout(8000), headers:{'Content-Type':'application/json'}, body:JSON.stringify({username:current.username,password,session_id:current.sessionId})});
      if (version !== revision || identity !== current) return {status:'stale'};
      if (!response.ok) return {status:response.status === 429 ? 'limited' : response.status === 401 ? 'invalid' : 'offline'};
      const data = await response.json();
      if (version !== revision || identity !== current) return {status:'stale'};
      if (!token(data.token) || data.session_id !== current.sessionId || !userValid(data.user) || data.user.id !== current.userId || data.user.username !== current.username) return {status:'offline'};
      // Recheck the new bearer independently: the session may have been revoked
      // while the password request was in flight.
      const verified = await me(current.server, data.token);
      if (version !== revision || identity !== current) return {status:'stale'};
      if (!verified || verified.session_id !== current.sessionId || !userValid(verified.user) || verified.user.id !== current.userId || verified.user.username !== current.username) return {status:'expired'};
      if (logoutPending || revoked) return {status:'stale'};
      accessToken = data.token; accessRevision++;
      return {status:'ok', token:data.token};
    } catch { return {status:version === revision && identity === current ? 'offline' : 'stale'}; }
    finally { busy = false; }
  }
  // Best effort only: access may have expired or the server may be offline.
  // Never fall back to legacy/global logout or send refresh credentials here.
  async function revoke() {
    const current = identity, version = revision, secret = accessToken;
    if (!current || !secret || logoutPending || revoked) return false;
    logoutPending = true;
    try {
      const response = await fetch(current.server + '/api/auth/logout', {...request, method:'POST', signal:AbortSignal.timeout(8000), headers:{'Content-Type':'application/json',Authorization:'Bearer ' + secret}, body:'{}'});
      if (version !== revision || identity !== current || !response.ok) return false;
      revoked = true; accessToken = null; accessRevision++; return true;
    } catch { return false; }
    finally { if (version === revision && identity === current) logoutPending = false; }
  }
  return {bind, clear, verify, readPolicy, revoke, snapshot:() => identity ? {...identity} : null, isBound:() => !!identity};
}
module.exports = {createLockIdentity};
