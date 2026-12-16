'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

// Windows DPAPI via Electron safeStorage. Optional direct DPAPI is experimental
// and is never enabled by the production caller. Neither protects against an
// attacker running as the same OS user. Callers must rotate refresh tokens and
// handle a lost rotation response or failed write by requiring a fresh login.
function createRememberedSessionStore({safeStorage, directory, platform = process.platform, now = Date.now, directDpapi = null}) {
  if (directDpapi && (typeof directDpapi.protect !== 'function' || typeof directDpapi.unprotect !== 'function')) throw new TypeError('Invalid direct DPAPI provider');
  const directMagic = Buffer.from('RDPM-DPAPI-1\0', 'ascii');
  const locks = new Map();
  function normalizeScope(scope) {
    if (!scope || typeof scope.server !== 'string' || scope.server.length > 1000 || !Number.isSafeInteger(scope.userId) || scope.userId < 1 || typeof scope.userName !== 'string' || !scope.userName || scope.userName.length > 150) throw new Error('Некорректная область сеанса.');
    let url;
    try { url = new URL(scope.server); } catch { throw new Error('Некорректный адрес сервера.'); }
    if (url.username || url.password || url.search || url.hash || !url.hostname || !['http:', 'https:'].includes(url.protocol)) throw new Error('Некорректный адрес сервера.');
    if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('Запоминание доступно только через HTTPS или локально.');
    const server = (url.origin + url.pathname).replace(/\/+$/, '');
    return {server, userId:scope.userId, userName:scope.userName};
  }
  function filename(scope) {
    const key = JSON.stringify([scope.server, scope.userId, scope.userName]);
    return path.join(directory, crypto.createHash('sha256').update(key).digest('hex') + '.dat');
  }
  function requireEncryption() {
    if (platform !== 'win32' || (!directDpapi && !safeStorage?.isEncryptionAvailable())) throw new Error('Защищённое запоминание доступно только в Windows при доступном хранилище ОС.');
  }
  async function encrypt(value) {
    if (!directDpapi) return safeStorage.encryptString(value);
    const plain = Buffer.from(value, 'utf8');
    try {
      const ciphertext = await directDpapi.protect(plain);
      if (!Buffer.isBuffer(ciphertext) || !ciphertext.length || ciphertext.length + directMagic.length > 16384) throw new Error('Invalid encrypted session');
      return Buffer.concat([directMagic, ciphertext]);
    } finally { plain.fill(0); }
  }
  async function decrypt(bytes) {
    if (bytes.subarray(0, directMagic.length).equals(directMagic)) {
      if (!directDpapi) throw new Error('Direct DPAPI provider unavailable');
      const plain = await directDpapi.unprotect(bytes.subarray(directMagic.length));
      if (!Buffer.isBuffer(plain)) throw new Error('Invalid decrypted session');
      try {
        if (!plain.length || plain.length > 16384) throw new Error('Invalid decrypted session');
        return plain.toString('utf8');
      } finally { plain.fill(0); }
    }
    if (!safeStorage?.isEncryptionAvailable()) throw new Error('Legacy safeStorage unavailable');
    return safeStorage.decryptString(bytes);
  }
  function valid(value) {
    return !!value && typeof value.sessionId === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value.sessionId) &&
      typeof value.refreshToken === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value.refreshToken) &&
      Number.isSafeInteger(value.expiresAt) && value.expiresAt > now();
  }
  function serialize(file, action) {
    const before = locks.get(file) || Promise.resolve();
    const task = before.catch(() => {}).then(action);
    locks.set(file, task);
    return task.finally(() => { if (locks.get(file) === task) locks.delete(file); });
  }
  return {
    async get(rawScope) {
      requireEncryption(); const scope = normalizeScope(rawScope), file = filename(scope);
      return serialize(file, async () => {
        let bytes; try { bytes = await fs.readFile(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
        if (bytes.length > 16384) throw new Error('Некорректные сохранённые данные сеанса.');
        let saved; try { saved = JSON.parse(await decrypt(bytes)); } catch { throw new Error('Не удалось расшифровать сохранённый сеанс.'); }
        if (!saved || JSON.stringify(saved.scope) !== JSON.stringify(scope)) throw new Error('Сохранённый сеанс не соответствует учётной записи.');
        if (!valid(saved.value)) { await fs.rm(file, {force:true}); return null; }
        const {sessionId, refreshToken, expiresAt} = saved.value;
        return {sessionId, refreshToken, expiresAt};
      });
    },
    async put(rawScope, value) {
      requireEncryption(); const scope = normalizeScope(rawScope), file = filename(scope);
      if (!valid(value)) throw new Error('Некорректные данные сеанса.');
      // Persist only these fields; never copy a password or arbitrary input.
      const {sessionId, refreshToken, expiresAt} = value;
      return serialize(file, async () => {
        await fs.mkdir(directory, {recursive:true, mode:0o700});
        const temp = file + '.' + crypto.randomUUID() + '.tmp';
        try {
          const ciphertext = await encrypt(JSON.stringify({scope, value:{sessionId, refreshToken, expiresAt}}));
          await fs.writeFile(temp, ciphertext, {mode:0o600, flag:'wx'});
          await fs.rename(temp, file);
        } finally { await fs.rm(temp, {force:true}); }
      });
    },
    async remove(rawScope) {
      // Deleting ciphertext should remain possible if safeStorage becomes unavailable.
      const scope = normalizeScope(rawScope), file = filename(scope);
      return serialize(file, () => fs.rm(file, {force:true}));
    },
    // Locked-exit cleanup must not erase a newer session saved for the same
    // account. Do the comparison and removal under the same per-file queue.
    async removeIfSession(rawScope, sessionId) {
      const scope = normalizeScope(rawScope), file = filename(scope);
      if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(sessionId)) throw new Error('Некорректный сеанс.');
      return serialize(file, async () => {
        let bytes; try { bytes = await fs.readFile(file); } catch (error) { if (error.code === 'ENOENT') return true; throw error; }
        if (bytes.length > 16384) throw new Error('Некорректные сохранённые данные сеанса.');
        requireEncryption();
        let saved; try { saved = JSON.parse(await decrypt(bytes)); } catch { throw new Error('Не удалось расшифровать сохранённый сеанс.'); }
        if (!saved || JSON.stringify(saved.scope) !== JSON.stringify(scope) || typeof saved.value?.sessionId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(saved.value.sessionId)) throw new Error('Сохранённый сеанс не соответствует учётной записи.');
        if (saved.value.sessionId !== sessionId) return false;
        await fs.rm(file, {force:true});
        return true;
      });
    },
  };
}
module.exports = { createRememberedSessionStore };
