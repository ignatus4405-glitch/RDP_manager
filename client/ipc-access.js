'use strict';
const { pathToFileURL } = require('node:url');
function requireWindowFrame(event, window, expectedFile) {
  const contents = window && !window.isDestroyed() ? window.webContents : null;
  if (!contents || event?.sender !== contents || !event.senderFrame || event.senderFrame !== contents.mainFrame || event.senderFrame.url !== pathToFileURL(expectedFile).href) {
    throw new Error('Недопустимый отправитель IPC.');
  }
}
function protectLocalWindow(window, expectedFile) {
  const allowed = pathToFileURL(expectedFile).href;
  window.webContents.setWindowOpenHandler(() => ({action:'deny'}));
  for (const name of ['will-navigate', 'will-redirect']) {
    window.webContents.on(name, (event, target) => { if (target !== allowed) event.preventDefault(); });
  }
}
module.exports = { requireWindowFrame, protectLocalWindow };
