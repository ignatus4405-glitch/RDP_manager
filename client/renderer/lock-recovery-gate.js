'use strict';
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory;
  else root.createLockRecoveryGate = factory;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createLockRecoveryGate({bridge}) {
  let initialized = false, enabled = false, armed = false, restoreAllowed = false, lockEnabled = false, initializing = null, bound = null, bindingRevision = 0;
  async function initialize() {
    if (initializing) return initializing;
    if (initialized) return {enabled,armed,restoreAllowed,lockEnabled};
    const operation = (async () => {
      if (!bridge) { restoreAllowed = true; return {enabled,armed,restoreAllowed,lockEnabled}; }
      try {
        const result = await bridge.status();
        if (result?.enabled === false) { restoreAllowed = true; return {enabled,armed,restoreAllowed,lockEnabled}; }
        enabled = true; armed = result?.enabled === true && result.armed === true;
        lockEnabled = result?.lockEnabled === true;
        restoreAllowed = armed && result.restoreAllowed === true;
      } catch { enabled = true; armed = false; restoreAllowed = false; }
      return {enabled,armed,restoreAllowed,lockEnabled};
    })();
    initializing = operation;
    try { return await operation; } finally { initialized = true; initializing = null; }
  }
  // Must be called before displaying session data or persisting a rotated
  // credential. A manual password can clear only independently verified stale
  // markers; failure is reported, never treated as proof.
  async function bind(server, token, password) {
    const version = ++bindingRevision;
    bound = null;
    if (!initialized) return {ok:false,cleared:false};
    if (!enabled) return {ok:true,cleared:true};
    if (!armed || typeof server !== 'string' || !server || typeof token !== 'string' || !token) return {ok:false,cleared:false};
    // A denied automatic restore must never be converted into a successful
    // token-only bind if a caller forgets the startup gate.
    if (!restoreAllowed && (typeof password !== 'string' || !password)) return {ok:false,cleared:false};
    try {
      if (await bridge.bind(server,token) !== true || version !== bindingRevision) return {ok:false,cleared:false};
      let cleared = true;
      if (!restoreAllowed) {
        const proof = await bridge.confirmPassword(password);
        if (version !== bindingRevision || proof?.verified !== true) return {ok:false,cleared:false};
        cleared = proof.cleared === true;
      }
      bound = {server,token};
      return {ok:true,cleared};
    } catch { return {ok:false,cleared:false}; }
  }
  async function activate(server, token) {
    if (!initialized || (enabled && (!armed || !bound || bound.server !== server || bound.token !== token))) return false;
    if (!lockEnabled) return true;
    const version = bindingRevision;
    try { return await bridge.activate(server,token) === true && version === bindingRevision; } catch { return false; }
  }
  async function updatePolicy(token) {
    if (!initialized || !lockEnabled) return false;
    try { return await bridge.updatePolicy(token) === true; } catch { return false; }
  }
  async function endSession() {
    bindingRevision++; bound = null;
    if (!initialized || !enabled) return true;
    try { return await bridge.endSession() === true; } catch { return false; }
  }
  return {initialize,bind,activate,updatePolicy,endSession};
});
