'use strict';
// Disposable Windows CI only: the real Electron clipboard and the actual
// application's capability-based source, controlled over private stdio.
const { app, clipboard } = require('electron');
const readline = require('node:readline');
const { createClipboardFileSource } = require('../../../client/clipboard-file-source');
require('node:fs').mkdirSync(process.env.RDP_CLIPBOARD_ELECTRON_DATA, { recursive:true });
app.setPath('userData', process.env.RDP_CLIPBOARD_ELECTRON_DATA);
app.whenReady().then(async () => {
  const source = createClipboardFileSource({ clipboard });
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    let request;
    try {
      request = JSON.parse(line);
      const value = request.action === 'inspect' ? await source.inspect() :
        request.action === 'read' ? (await source.read(request.fileId, request.offset, request.size)).toString('base64') :
          (() => { throw new Error('Unknown action'); })();
      process.stdout.write(`RDP_SOURCE ${JSON.stringify({ id:request.id, value })}\n`);
    } catch (error) {
      process.stdout.write(`RDP_SOURCE ${JSON.stringify({ id:request?.id, error:error.message })}\n`);
    }
  }
  app.quit();
}).catch(error => { console.error(error); app.exit(1); });
