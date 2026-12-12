'use strict';
const {createLockRecoveryGuard} = require('./lock-recovery-guard');
const {createLockIdentity} = require('./lock-identity');

// Main-process service. The caller must arm before auto-restore or displaying
// authenticated data, must call bind before showing the session, and must gate
// *both* remembered refresh and sessionStorage access on restoreAllowed.
// This service is not yet connected to application startup/IPC.
function createLockRecoveryService({directory, fetch, isLocked, securityRevision, mayClose, guardOptions = {}}) {
  if (typeof fetch !== 'function' || typeof isLocked !== 'function' || typeof securityRevision !== 'function' || typeof mayClose !== 'function') throw new TypeError('Invalid recovery service dependencies');
  let proof = null, busy = false, generation = 0;
  const anchor = createLockIdentity({fetch});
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
  function arm() { return guard.arm(); }
  async function bind(server, token) {
    if (busy || !guard.isArmed() || isLocked()) return false;
    busy = true; const epoch = ++generation, revision = securityRevision();
    try {
      if (!await anchor.bind(server, token) || !stable(epoch, revision)) return false;
      const current = anchor.snapshot();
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
      return true;
    } catch { return false; }
    finally { busy = false; }
  }
  // A renderer may request this operation, but cannot supply a claimed result:
  // the password and bound session are rechecked with the original server.
  async function verifyAndClear(password) {
    if (busy || !guard.isArmed() || !guard.isBound() || !anchor.isBound() || isLocked()) return false;
    busy = true; const epoch = generation, revision = securityRevision(), current = anchor.snapshot();
    try {
      const result = await anchor.verify(password);
      if (result.status !== 'ok' || !stable(epoch, revision)) return false;
      proof = current;
      return guard.clearStaleAfterPassword(current);
    } catch { return false; }
    finally { proof = null; busy = false; }
  }
  function close() {
    if (busy || isLocked()) return false;
    generation++;
    let released = true;
    for (const item of guards) if (item.isArmed() && !item.release()) released = false;
    if (released) anchor.clear();
    return released;
  }
  // The returned guard has no password-verified cleanup API exposed. It can be
  // supplied to the lock coordinator only from main process code.
  return {arm, bind, verifyAndClear, close, get recoveryGuard() { return guard; }};
}
module.exports = {createLockRecoveryService};
