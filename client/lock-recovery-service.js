'use strict';
const {createLockRecoveryGuard} = require('./lock-recovery-guard');
const {createLockIdentity} = require('./lock-identity');

// Main-process service. The caller must arm before auto-restore or displaying
// authenticated data, must call bind before showing the session, and must gate
// *both* remembered refresh and sessionStorage access on restoreAllowed.
// This service is not yet connected to application startup/IPC.
function createLockRecoveryService({directory, fetch, isLocked, securityRevision, mayClose, guardOptions = {}}) {
  if (typeof fetch !== 'function' || typeof isLocked !== 'function' || typeof securityRevision !== 'function' || typeof mayClose !== 'function') throw new TypeError('Invalid recovery service dependencies');
  let proof = null, busy = false, generation = 0, startupAllowed = null, authorization = null;
  let anchor = createLockIdentity({fetch});
  function newGuard() {
    return createLockRecoveryGuard({
      ...guardOptions, directory,
      mayRelease:() => !busy && !isLocked() && mayClose() === true,
      mayCleanStale:identity => proof === identity && !isLocked(),
    });
  }
  let guard = newGuard();
  const guards = [guard];
  const stable = (epoch, revision) => generation === epoch && !isLocked() && securityRevision() === revision;
  function arm() {
    const result = guard.arm();
    if (startupAllowed === null) startupAllowed = result.armed === true && result.restoreAllowed === true;
    return result;
  }
  function canActivate(server, token) {
    return !busy && !isLocked() && guard.isArmed() && !!authorization && authorization.verified === true &&
      authorization.server === server && authorization.token === token && authorization.revision === securityRevision();
  }
  async function bind(server, token) {
    if (busy || !guard.isArmed() || isLocked()) return false;
    authorization = null;
    busy = true; const epoch = ++generation, revision = securityRevision(), currentAnchor = anchor;
    try {
      if (!await currentAnchor.bind(server, token) || !stable(epoch, revision)) return false;
      const current = currentAnchor.snapshot();
      if (!current || !stable(epoch, revision)) return false;
      if (!guard.bindIdentity(current)) {
        // Keep every previous marker until orderly exit. Removing it while a
        // different account is becoming active could let that account clear a
        // crashed session belonging to someone else.
        const next = newGuard();
        if (!next.arm().armed) return false;
        guards.push(next);
        if (!next.bindIdentity(current) || !stable(epoch, revision)) return false;
        guard = next;
      }
      authorization = {server, token, revision, verified:startupAllowed === true};
      return true;
    } catch { return false; }
    finally { if (generation === epoch) busy = false; }
  }
  // A renderer may request this operation, but cannot supply a claimed result:
  // the password and bound session are rechecked with the original server.
  async function verifyAndClear(password) {
    const denied = () => ({verified:false, cleared:false});
    if (busy || !guard.isArmed() || !guard.isBound() || !anchor.isBound() || isLocked()) return denied();
    if (!authorization) return denied();
    authorization.verified = false;
    busy = true; const epoch = generation, revision = securityRevision(), currentAnchor = anchor, current = anchor.snapshot();
    try {
      const result = await currentAnchor.verify(password);
      if (result.status !== 'ok' || !stable(epoch, revision)) return denied();
      authorization.verified = true; authorization.revision = revision;
      proof = current;
      // A verified password authorizes this login, not removal of unrelated,
      // live, corrupt or inaccessible markers. Keep these results distinct.
      return {verified:true, cleared:guard.clearStaleAfterPassword(current)};
    } catch { return denied(); }
    finally { if (generation === epoch) { proof = null; busy = false; } }
  }
  // Ending an unlocked session invalidates any pending bind/password proof but
  // retains all recovery markers. A new identity anchor prevents a hung old
  // verifier from blocking or altering a subsequent login.
  function cancelPending() {
    if (isLocked()) return false;
    generation++; proof = null; busy = false; authorization = null; anchor.clear();
    anchor = createLockIdentity({fetch});
    return true;
  }
  function close() {
    if (busy || isLocked()) return false;
    generation++; authorization = null;
    let released = true;
    for (const item of guards) if (item.isArmed() && !item.release()) released = false;
    if (released) anchor.clear();
    return released;
  }
  // The returned guard has no password-verified cleanup API exposed. It can be
  // supplied to the lock coordinator only from main process code.
  return {arm, bind, verifyAndClear, canActivate, cancelPending, close, get recoveryGuard() { return guard; }};
}
module.exports = {createLockRecoveryService};
