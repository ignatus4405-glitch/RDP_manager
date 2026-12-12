'use strict';
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory;
  else root.createRememberedSession = factory;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createRememberedSession({store, storage}) {
  const key = 'rdp_remembered_session';
  let revision = 0, tail = Promise.resolve();
  function queue(operation) {
    const task = tail.catch(() => {}).then(operation);
    tail = task; return task;
  }
  function pointer() {
    try {
      const p = JSON.parse(storage.getItem(key) || 'null');
      if (!p || typeof p.server !== 'string' || !Number.isSafeInteger(p.userId) || p.userId < 1 || typeof p.userName !== 'string' || !p.userName || typeof p.sessionId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(p.sessionId)) return null;
      return p;
    } catch { return null; }
  }
  function scope(p) { return {server:p.server, userId:p.userId, userName:p.userName}; }
  async function save(s, data) {
    if (!store || !s || !data || typeof data.session_id !== 'string' || typeof data.refresh_token !== 'string') throw new Error('Сервер не предоставил защищённый сеанс для запоминания.');
    const rev = revision;
    return queue(async () => {
      if (rev !== revision) return false;
      const value = {sessionId:data.session_id, refreshToken:data.refresh_token, expiresAt:data.expires_at};
      await store.put(s, value);
      if (rev !== revision) { await store.remove(s); return false; }
      try { storage.setItem(key, JSON.stringify({...scope(s), sessionId:data.session_id})); }
      catch (error) { try { await store.remove(s); } catch {} throw error; }
      return true;
    });
  }
  // Remove the saved secret before sending it: a crash or lost response cannot
  // cause this client to replay a potentially consumed refresh credential.
  async function take(expected) {
    const rev = revision;
    return queue(async () => {
      if (rev !== revision || !store) return null;
      const p = pointer();
      if (!p || (expected && (p.server !== expected.server || p.sessionId !== expected.sessionId))) return null;
      const s = scope(p), value = await store.get(s);
      if (rev !== revision) return null;
      if (!value) { storage.removeItem(key); return null; }
      if (value.sessionId !== p.sessionId) throw new Error('Сохранённый сеанс не совпадает с учётной записью.');
      await store.remove(s);
      if (rev !== revision) return null;
      storage.removeItem(key);
      return {scope:s, ...value};
    });
  }
  function forget() {
    const p = pointer(); revision++; storage.removeItem(key);
    return queue(async () => { if (p && store) await store.remove(scope(p)); });
  }
  return {save, take, forget, pointer};
});
