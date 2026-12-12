'use strict';
// Launched only with an inherited IPC channel. No application window, tokens,
// credentials or remote session handles are passed to this disposable process.
const {app, dialog} = require('electron');
if (!process.send || !process.connected) process.exit(1);
let started = false;
process.on('disconnect', () => app.exit(1));
process.on('message', async message => {
  if (started || !message || message.type !== 'dialog' || !['showMessageBox','showOpenDialog','showSaveDialog'].includes(message.method) || !message.options || typeof message.options !== 'object' || Array.isArray(message.options)) return;
  started = true;
  try {
    await app.whenReady();
    if (!process.connected) return app.exit(1);
    const value = await dialog[message.method](message.options);
    if (!process.connected) return app.exit(1);
    process.send({type:'result', value}, () => app.exit(0));
  } catch { app.exit(1); }
});
