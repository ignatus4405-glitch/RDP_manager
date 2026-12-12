'use strict';
// Best-effort server logout and local remembered-token cleanup. The caller
// retains the recovery marker and closes the app only on explicit user action.
function createLockedSessionExit({platform, rememberedSessions, quit}) {
  if (typeof platform !== 'string' || !rememberedSessions || typeof rememberedSessions.removeIfSession !== 'function' || typeof quit !== 'function') throw new TypeError('Invalid exit dependencies');
  let key = null, revoked = false, removed = false, offered = false;
  function mayHaveRemembered(server) {
    const u = new URL(server);
    return u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(u.hostname));
  }
  async function run({identity, revoke, force = false, revision = 0, isCurrent = () => true}) {
    if (!identity || typeof isCurrent !== 'function' || !isCurrent() || typeof revoke !== 'function' || typeof force !== 'boolean' || typeof identity.server !== 'string' || !Number.isSafeInteger(identity.userId) || identity.userId < 1 || typeof identity.username !== 'string' || !identity.username || identity.username.length > 100 || !/^[A-Za-z0-9_-]{43}$/.test(identity.sessionId || '')) return false;
    try {
      const url = new URL(identity.server);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return false;
    } catch { return false; }
    const currentKey = JSON.stringify([identity.server,identity.userId,identity.username,identity.sessionId,revision]);
    if (key !== currentKey) { key = currentKey; revoked = false; removed = false; offered = false; }
    if (force && !offered) return false;
    try {
      const results = await Promise.all([
        revoked ? true : Promise.resolve().then(revoke).then(result => result === true, () => false),
        removed ? true : Promise.resolve().then(async () => {
          if (platform !== 'win32' || !mayHaveRemembered(identity.server)) return true;
          return await rememberedSessions.removeIfSession({server:identity.server,userId:identity.userId,userName:identity.username},identity.sessionId) === true;
        }).catch(() => false),
      ]);
      if (!isCurrent()) return false;
      revoked ||= results[0]; removed ||= results[1];
      if ((!revoked || !removed) && !force) { offered = true; return 'unconfirmed'; }
      return await quit({revoked,removed}, isCurrent) === true;
    } catch { return false; }
  }
  function cancel() { offered = false; }
  return {run, cancel};
}
module.exports = {createLockedSessionExit};
