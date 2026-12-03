'use strict';
const path = require('node:path');
const { fileURLToPath } = require('node:url');

// Chromium and Node serialize some valid file path characters differently
// (notably ~). Compare decoded filesystem paths, not their URL spelling.
// Queries and fragments are forbidden so the privileged document is exact.
function isExpectedDocument(url, expectedFile) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'file:' || parsed.search || parsed.hash) return false;
    return path.normalize(fileURLToPath(parsed)) === path.normalize(expectedFile);
  } catch { return false; }
}
function requireWindowFrame(event, window, expectedFile) {
  const contents = window && !window.isDestroyed() ? window.webContents : null;
  if (!contents || event?.sender !== contents || !event.senderFrame || event.senderFrame !== contents.mainFrame || !isExpectedDocument(event.senderFrame.url, expectedFile)) {
    throw new Error('Недопустимый отправитель IPC.');
  }
}
function protectLocalWindow(window, expectedFile) {
  window.webContents.setWindowOpenHandler(() => ({action:'deny'}));
  for (const name of ['will-navigate', 'will-redirect']) {
    window.webContents.on(name, (event, target) => { if (!isExpectedDocument(target, expectedFile)) event.preventDefault(); });
  }
}
function validateLaunchConnection(conn) {
  if (!conn || typeof conn !== 'object' || Array.isArray(conn) ||
      !['rdp', 'anydesk', 'rustdesk'].includes(conn.type) ||
      typeof conn.address !== 'string' || !conn.address.trim() || conn.address.length > 300 ||
      /[\x00-\x1f\x7f]/.test(conn.address) ||
      (conn.name != null && (typeof conn.name !== 'string' || conn.name.length > 300 || /[\x00-\x1f\x7f]/.test(conn.name))) ||
      (conn.username != null && (typeof conn.username !== 'string' || conn.username.length > 256 || /[\x00-\x1f\x7f]/.test(conn.username))) ||
      (conn.port != null && (!Number.isInteger(conn.port) || conn.port < 1 || conn.port > 65535))) {
    throw new TypeError('Некорректные параметры подключения.');
  }
  return {type:conn.type, address:conn.address.trim(), name:conn.name || conn.address.trim(), username:conn.username || '', port:conn.port ?? 3389};
}
module.exports = { requireWindowFrame, protectLocalWindow, isExpectedDocument, validateLaunchConnection };
