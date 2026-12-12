'use strict';
// Refresh secrets are memory-only unless the explicit protected-storage hooks are enabled.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.createManagedSession = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  return function createManagedSession({ fetch, getToken, setToken, persistence = null }) {
    let server = '', id = null, refreshSecret = null, generation = 0, pending = null, closing = false;
    function replace(base, data) {
      generation++; server = base; id = typeof data.session_id === 'string' ? data.session_id : null;
      refreshSecret = id && typeof data.refresh_token === 'string' ? data.refresh_token : null;
      pending = null; closing = false; setToken(data.token || null, id);
    }
    function clear() { generation++; server = ''; id = null; refreshSecret = null; pending = null; closing = false; setToken(null, null); }
    async function refresh(failedToken) {
      if (closing || !id) return false;
      if (getToken() !== failedToken) return !!getToken();
      if (pending) return pending;
      if (!refreshSecret) return false;
      const version = generation, secret = refreshSecret, base = server, sessionId = id;
      const task = (async () => {
        // The response may be lost after the server rotates. Never retry this
        // secret automatically: the user must authenticate again on failure.
        refreshSecret = null;
        let saved = null;
        try {
          if (persistence) saved = await persistence.beforeRefresh({server:base, sessionId});
        } catch {
          // No request was sent; the old credential can still be used in memory.
          if (generation === version && id === sessionId) refreshSecret = secret;
          persistence?.onError?.();
          return false;
        }
        try {
          if (generation !== version || id !== sessionId || server !== base) return false;
          const response = await fetch(base + '/api/auth/refresh', {method:'POST', credentials:'omit', cache:'no-store', redirect:'error', signal:AbortSignal.timeout(8000), headers:{'Content-Type':'application/json'}, body:JSON.stringify({refresh_token:secret})});
          const data = await response.json().catch(() => ({}));
          if (!response.ok || typeof data.token !== 'string' || typeof data.refresh_token !== 'string' || data.session_id !== sessionId) return false;
          if (generation !== version || id !== sessionId || server !== base) return false;
          if (saved && persistence) {
            try { await persistence.afterRefresh(saved, data); }
            catch { persistence.onError?.(); }
            if (generation !== version || id !== sessionId || server !== base) return false;
          }
          refreshSecret = data.refresh_token; setToken(data.token, id); return true;
        } catch { return false; }
      })();
      pending = task;
      try { return await task; } finally { if (pending === task) pending = null; }
    }
    function acceptReauth(data, expected) {
      if (closing || !expected || generation !== expected.epoch || server !== expected.server || id !== expected.sessionId || data.session_id !== id || typeof data.token !== 'string') return false;
      setToken(data.token, id);
      return true;
    }
    async function signOut() {
      if (closing) return false;
      // Wait for an in-flight refresh before revoking so its new credential is
      // not left active. UI callers must block other requests during sign-out.
      const version = generation;
      const previous = pending || (refreshSecret ? refresh(getToken()) : null);
      closing = true;
      if (previous) await previous;
      if (generation !== version) return false;
      const base = server, sessionId = id, token = getToken();
      if (!sessionId || !token) { clear(); return false; }
      let ok = false;
      try {
        const response = await fetch(base + '/api/auth/logout', {method:'POST', credentials:'omit', cache:'no-store', redirect:'error', signal:AbortSignal.timeout(8000), headers:{'Content-Type':'application/json', Authorization:'Bearer ' + token}, body:'{}'});
        ok = response.ok;
      } catch { /* local cleanup still happens; caller explains failed revoke */ }
      if (generation === version) clear();
      return ok;
    }
    return { replace, clear, refresh, acceptReauth, signOut, isClosing:() => closing, sessionId:() => id, epoch:() => generation };
  };
});
