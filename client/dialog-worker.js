'use strict';
// Launched only with an inherited IPC channel. No application window, tokens,
// credentials or remote session handles are passed to this disposable process.
const {app, dialog} = require('electron');
if (!process.send || !process.connected || !process.env.RDP_MANAGER_DIALOG_PROFILE) process.exit(1);
// Avoid sharing Chromium caches with the parent or another helper. The parent
// removes this disposable profile only after this process has exited.
app.setPath('userData', process.env.RDP_MANAGER_DIALOG_PROFILE);
app.setPath('sessionData', process.env.RDP_MANAGER_DIALOG_PROFILE);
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
