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
module.exports = { requireWindowFrame, protectLocalWindow, isExpectedDocument };
