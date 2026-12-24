'use strict';
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const { Client } = require('ssh2');
const { createSftpEditor } = require('./sftp-editor');
const { createSftpProperties } = require('./sftp-properties');
const { createSftpOperations } = require('./sftp-operations');

// SSH runs in the Electron main process, never in the remote site's context.
// The user confirms the server key before any password is sent.
function createSshSession({ verifyHost, emit, chooseUpload, chooseDownload, confirmOverwrite, confirmDelete = async () => false, stageFile, publishFile, readClipboardFiles = async () => [], localStart = os.homedir(), makeClient = () => new Client() }) {
  let current = null;
  const editor = createSftpEditor({ getState: (id) => get(id, 'sftp'), isCurrent: (state) => state === current });
  const properties = createSftpProperties({ getState: (id) => get(id, 'sftp'), isCurrent: (state) => state === current });
  const operations = createSftpOperations({ getState: (id) => get(id, 'sftp'), isCurrent: (state) => state === current, confirmDelete, stageFile, publishFile, progress: (state, event) => send(state, 'progress', event) });
  function send(state, type, extra = {}) { if (state === current) emit({ id: state.id, type, ...extra }); }
  function close(id) {
    if (!current || (id && current.id !== id)) return;
    const state = current; current = null; editor.reset(); properties.reset();
    try { state.channel?.close(); } catch {}
    try { state.client.end(); } catch {}
  }
  function get(id, mode) {
    if (!current || current.id !== id || !current.ready || (mode && current.mode !== mode)) throw new Error('SSH-сеанс не подключён.');
    return current;
  }
  function validPath(value) {
    if (typeof value !== 'string' || !value || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Недопустимый путь.');
    return value;
  }
  function open(options) {
    if (!options || typeof options !== 'object' || Array.isArray(options) ||
        typeof options.host !== 'string' || typeof options.username !== 'string' ||
        (options.port != null && !(typeof options.port === 'number' || (typeof options.port === 'string' && /^[0-9]{1,5}$/.test(options.port))))) {
      throw new Error('Некорректные параметры SSH.');
    }
    const host = options.host.trim(); const username = options.username.trim();
    const password = options.password; const port = options.port == null ? 22 : Number(options.port); const mode = options.mode;
    if (!host || host.length > 253 || /[\s/@?#\x00-\x1f]/.test(host) || !username || username.length > 256 || /[\x00-\x1f\x7f]/.test(username) || typeof password !== 'string' || Buffer.byteLength(password) > 8192 || !Number.isInteger(port) || port < 1 || port > 65535 || !['ssh', 'sftp'].includes(mode)) throw new Error('Некорректные параметры SSH.');
    close();
    const state = { id: crypto.randomUUID(), client: makeClient(), mode, ready: false, channel: null, sftp: null, busy: false };
    current = state;
    const fail = (err) => { if (current !== state) return; send(state, 'error', { message: String(err?.message || 'Ошибка SSH').slice(0, 500) }); close(state.id); };
    state.client.on('error', fail);
    state.client.on('close', () => { if (current === state) { send(state, 'close'); current = null; editor.reset(); properties.reset(); } });
    state.client.on('ready', () => {
      if (current !== state) return;
      if (mode === 'ssh') {
        state.client.shell({ term: 'xterm-256color', cols: 100, rows: 30 }, (err, channel) => {
          if (current !== state) { channel?.close(); return; }
          if (err) return fail(err);
          state.channel = channel; state.ready = true;
          send(state, 'ready');
          channel.on('data', (data) => send(state, 'data', { bytes: new Uint8Array(data) }));
          channel.stderr.on('data', (data) => send(state, 'data', { bytes: new Uint8Array(data) }));
          channel.on('close', () => { if (current === state) { send(state, 'close'); close(state.id); } });
        });
      } else {
        state.client.sftp((err, sftp) => {
          if (current !== state) { sftp?.end(); return; }
          if (err) return fail(err);
          state.sftp = sftp; state.ready = true; send(state, 'ready');
        });
      }
    });
    // Give the renderer time to subscribe and associate the returned id.
    setImmediate(() => {
      if (current !== state) return;
      try {
        state.client.connect({ host, port, username, password, readyTimeout: 20000, hostHash: 'sha256', hostVerifier: (hex, callback) => {
          if (current !== state || !/^[0-9a-f]{64}$/i.test(hex)) { callback(false); return; }
          const fingerprint = `SHA256:${Buffer.from(hex, 'hex').toString('base64').replace(/=+$/, '')}`;
          Promise.resolve().then(() => verifyHost({ host, port, fingerprint })).then((accepted) => callback(current === state && accepted === true), () => callback(false));
        } });
      } catch (error) { fail(error); }
    });
    return { id: state.id };
  }
  function write(id, data) {
    const state = get(id, 'ssh');
    if (typeof data !== 'string' || Buffer.byteLength(data) > 65536) throw new Error('Недопустимый ввод терминала.');
    state.channel.write(data);
  }
  function resize(id, cols, rows) {
    const state = get(id, 'ssh');
    if (!Number.isInteger(cols) || cols < 2 || cols > 1000 || !Number.isInteger(rows) || rows < 2 || rows > 1000) throw new Error('Недопустимый размер терминала.');
    state.channel.setWindow(rows, cols, 0, 0);
  }
  async function list(id, directory) {
    const state = get(id, 'sftp'); validPath(directory);
    const realpath = await new Promise((resolve, reject) => state.sftp.realpath(directory, (err, value) => err ? reject(err) : resolve(value)));
    const files = await new Promise((resolve, reject) => state.sftp.readdir(realpath, (err, value) => err ? reject(err) : resolve(value)));
    if (current !== state) throw new Error('SSH-сеанс закрыт.');
    if (files.length > 10000) throw new Error('Слишком много файлов в каталоге.');
    return { path: realpath, files: files.filter((x) => x.filename !== '.' && x.filename !== '..').map((x) => ({ name: x.filename, directory: x.attrs.isDirectory(), file: x.attrs.isFile(), link: x.attrs.isSymbolicLink(), size: x.attrs.size, modified: x.attrs.mtime })) };
  }
  function validName(name, forWindows = false) {
    if (typeof name !== 'string' || !name || name === '.' || name === '..' || name.length > 255 || /[\\/\x00-\x1f\x7f]/.test(name)) throw new Error('Недопустимое имя файла.');
    if (forWindows && (/[<>:"|?*]/.test(name) || /[. ]$/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name))) throw new Error('Имя файла не поддерживается Windows.');
    return name;
  }
  async function localList(id, directory) {
    const state = get(id, 'sftp');
    const requested = directory == null ? localStart : validPath(directory);
    if (!path.isAbsolute(requested)) throw new Error('Укажите абсолютный локальный путь.');
    const realpath = await fs.realpath(requested);
    const entries = await fs.readdir(realpath, { withFileTypes: true });
    if (entries.length > 10000) throw new Error('Слишком много файлов в каталоге.');
    const files = await Promise.all(entries.map(async (entry) => {
      try {
        const stat = await fs.lstat(path.join(realpath, entry.name));
        return { name: entry.name, directory: stat.isDirectory(), file: stat.isFile(), link: stat.isSymbolicLink(), size: stat.size, modified: Math.floor(stat.mtimeMs / 1000) };
      } catch { return null; }
    }));
    if (current !== state) throw new Error('SSH-сеанс закрыт.');
    return { path: realpath, parent: path.dirname(realpath), files: files.filter(Boolean) };
  }
  function ensureAuthorized(authorized) {
    if (typeof authorized !== 'function' || authorized() !== true) throw new Error('Состояние блокировки изменилось; передача не начата.');
  }
  async function transferBetween(id, localDirectory, remoteDirectory, name, direction, authorized = () => true) {
    const state = get(id, 'sftp');
    validPath(localDirectory); validPath(remoteDirectory); validName(name, direction === 'download' && process.platform === 'win32');
    if (!path.isAbsolute(localDirectory) || !remoteDirectory.startsWith('/')) throw new Error('Укажите абсолютные пути каталогов.');
    if (!['upload', 'download'].includes(direction)) throw new Error('Неизвестное направление передачи.');
    if (state.busy) throw new Error('Другая передача ещё выполняется.');
    state.busy = true; let tmp = null;
    const ensureOpen = () => { if (current !== state) throw new Error('SSH-сеанс закрыт.'); };
    try {
      const local = path.join(localDirectory, name); const remote = path.posix.join(remoteDirectory, name);
      const remoteStat = (target) => new Promise((resolve, reject) => state.sftp.lstat(target, (err, attrs) => err ? (err.code === 2 ? resolve(null) : reject(err)) : resolve(attrs)));
      const localStat = async (target) => { try { return await fs.lstat(target); } catch (err) { if (err.code === 'ENOENT') return null; throw err; } };
      if (direction === 'upload') {
        const source = await localStat(local); if (!source?.isFile()) throw new Error('Выберите обычный локальный файл.');
        const dest = await remoteStat(remote); ensureOpen();
        if (dest && !dest.isFile()) throw new Error('На сервере уже существует не обычный файл с таким именем.');
        if (dest && !await confirmOverwrite(remote, 'remote')) return { cancelled: true };
        ensureOpen(); ensureAuthorized(authorized);
        await new Promise((resolve, reject) => state.sftp.fastPut(local, remote, { step: (done, _chunk, total) => send(state, 'progress', { done, total, direction }) }, (err) => err ? reject(err) : resolve()));
      } else {
        const source = await remoteStat(remote); if (!source?.isFile()) throw new Error('Выберите обычный файл на сервере.');
        const dest = await localStat(local); ensureOpen();
        if (dest && !dest.isFile()) throw new Error('Локально уже существует не обычный файл с таким именем.');
        if (dest && !await confirmOverwrite(local, 'local')) return { cancelled: true };
        ensureOpen(); ensureAuthorized(authorized);
        tmp = path.join(localDirectory, `.${crypto.randomUUID()}.sftp-part`);
        await new Promise((resolve, reject) => state.sftp.fastGet(remote, tmp, { step: (done, _chunk, total) => send(state, 'progress', { done, total, direction }) }, (err) => err ? reject(err) : resolve()));
        ensureOpen();
        // Do not overwrite a file that appeared after the confirmation check.
        if (!dest) await fs.link(tmp, local); else { const latest = await localStat(local); if (!latest?.isFile() || latest.ino !== dest.ino || latest.dev !== dest.dev || latest.mtimeMs !== dest.mtimeMs || latest.size !== dest.size) throw new Error('Локальный файл изменился во время передачи.'); await fs.rename(tmp, local); tmp = null; }
      }
      return { ok: true };
    } finally { state.busy = false; if (tmp) await fs.rm(tmp, { force: true }).catch(() => {}); }
  }
  async function createDirectory(id, side, directory, name) {
    const state = get(id, 'sftp'); validPath(directory); validName(name, side === 'local' && process.platform === 'win32');
    if (state.busy) throw new Error('Другая передача ещё выполняется.');
    if (side === 'local') {
      if (!path.isAbsolute(directory)) throw new Error('Укажите абсолютный локальный путь.');
      await fs.mkdir(path.join(directory, name));
    } else if (side === 'remote') {
      if (!directory.startsWith('/')) throw new Error('Укажите абсолютный путь на сервере.');
      await new Promise((resolve, reject) => state.sftp.mkdir(path.posix.join(directory, name), (err) => err ? reject(err) : resolve()));
    } else throw new Error('Неизвестная панель.');
    if (current !== state) throw new Error('SSH-сеанс закрыт.');
    return { ok: true };
  }
  async function createFile(id, side, directory, name) {
    const state = get(id, 'sftp'); validPath(directory); validName(name, side === 'local' && process.platform === 'win32');
    if (state.busy) throw new Error('Другая передача ещё выполняется.');
    if (side === 'local') {
      if (!path.isAbsolute(directory)) throw new Error('Укажите абсолютный локальный путь.');
      const handle = await fs.open(path.join(directory, name), 'wx');
      await handle.close();
    } else if (side === 'remote') {
      if (!directory.startsWith('/')) throw new Error('Укажите абсолютный путь на сервере.');
      const remote = path.posix.join(directory, name);
      const handle = await new Promise((resolve, reject) => state.sftp.open(remote, 'wx', (err, value) => err ? reject(err) : resolve(value)));
      await new Promise((resolve, reject) => state.sftp.close(handle, (err) => err ? reject(err) : resolve()));
    } else throw new Error('Неизвестная панель.');
    if (current !== state) throw new Error('SSH-сеанс закрыт.');
    return { ok: true };
  }
  async function createLink(id, side, directory, name, target) {
    const state = get(id, 'sftp'); validPath(directory); validName(name); validPath(target);
    if (state.busy) throw new Error('Другая передача ещё выполняется.');
    if (side !== 'remote') throw new Error('Создание ссылок доступно только на сервере SFTP.');
    if (!directory.startsWith('/')) throw new Error('Укажите абсолютный путь на сервере.');
    await new Promise((resolve, reject) => state.sftp.symlink(target, path.posix.join(directory, name), (err) => err ? reject(err) : resolve()));
    if (current !== state) throw new Error('SSH-сеанс закрыт.');
    return { ok: true };
  }
  async function pasteFiles(id, remoteDirectory, authorized = () => true) {
    let started = false;
    const beginBatch = () => { if (started) return true; ensureAuthorized(authorized); started = true; return true; };
    const state = get(id, 'sftp'); validPath(remoteDirectory);
    if (!remoteDirectory.startsWith('/')) throw new Error('Укажите абсолютный путь на сервере.');
    if (state.busy) throw new Error('Другая передача ещё выполняется.');
    const files = await readClipboardFiles();
    if (current !== state) throw new Error('SSH-сеанс закрыт.');
    if (!Array.isArray(files) || files.length === 0) throw new Error('В буфере обмена нет локальных файлов.');
    if (files.length > 128) throw new Error('За один раз можно вставить до 128 файлов.');
    // Validate all entries before starting; directories and links are not copied.
    for (const file of files) {
      validPath(file);
      if (!path.isAbsolute(file)) throw new Error('Некорректный путь в буфере обмена.');
      validName(path.basename(file));
      if (!(await fs.lstat(file)).isFile()) throw new Error('Можно вставлять только отдельные обычные файлы, не папки и не ссылки.');
    }
    let count = 0;
    for (const file of files) {
      if (current !== state) throw new Error('SSH-сеанс закрыт.');
      let result;
      try { result = await transferBetween(id, path.dirname(file), remoteDirectory, path.basename(file), 'upload', beginBatch); }
      catch (error) { if (count) throw new Error(`Передано файлов: ${count}. Ошибка: ${error.message}`); throw error; }
      if (result.cancelled) return { cancelled: true, count };
      count++;
    }
    return { ok: true, count };
  }
  async function transfer(id, remote, direction, authorized = () => true) {
    const state = get(id, 'sftp'); validPath(remote);
    if (state.busy) throw new Error('Другая передача ещё выполняется.');
    state.busy = true; let tmp = null;
    try {
      if (direction === 'upload') {
        const local = await chooseUpload(); if (!local) return { cancelled: true };
        if (current !== state) throw new Error('SSH-сеанс закрыт.');
        const target = path.posix.join(remote, path.basename(local));
        const existing = await new Promise((resolve, reject) => state.sftp.stat(target, (err, attrs) => {
          if (err && err.code === 2) return resolve(null);
          if (err) return reject(err);
          resolve(attrs);
        }));
        if (existing && (existing.isDirectory() || !await confirmOverwrite(target))) return { cancelled: true };
        if (current !== state) throw new Error('SSH-сеанс закрыт.');
        ensureAuthorized(authorized);
        await new Promise((resolve, reject) => state.sftp.fastPut(local, target, { step: (done, _chunk, total) => send(state, 'progress', { done, total, direction }) }, (err) => err ? reject(err) : resolve()));
      } else if (direction === 'download') {
        const local = await chooseDownload(path.posix.basename(remote)); if (!local) return { cancelled: true };
        if (current !== state) throw new Error('SSH-сеанс закрыт.');
        ensureAuthorized(authorized);
        tmp = path.join(path.dirname(local), `.${path.basename(local)}.${crypto.randomUUID()}.part`);
        await new Promise((resolve, reject) => state.sftp.fastGet(remote, tmp, { step: (done, _chunk, total) => send(state, 'progress', { done, total, direction }) }, (err) => err ? reject(err) : resolve()));
        if (current !== state) throw new Error('SSH-сеанс закрыт.');
        await fs.rename(tmp, local); tmp = null;
      } else throw new Error('Неизвестное направление передачи.');
      return { ok: true };
    } finally { state.busy = false; if (tmp) await fs.rm(tmp, { force: true }).catch(() => {}); }
  }
  return { open, close, write, resize, list, localList, transfer, transferBetween, operate: operations.perform, createDirectory, createFile, createLink, pasteFiles, propertiesOpen: properties.open, propertiesSave: properties.save, propertiesReset: (id) => { get(id, 'sftp'); properties.reset(); }, editorOpen: editor.open, editorSave: editor.save, editorReset: (id) => { get(id, 'sftp'); editor.reset(); } };
}
module.exports = { createSshSession };
