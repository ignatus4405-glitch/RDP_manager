'use strict';
// Disposable Windows CI only. Electron's GUI executable does not reliably keep
// stdin open on Windows, so use an authenticated, loopback-only test channel.
if (process.platform !== 'win32' || !process.env.CI || !process.env.RUNNER_TEMP) throw new Error('Disposable Windows CI runner required');
const { app, clipboard, BrowserWindow } = require('electron');
const fs = require('node:fs');
const http = require('node:http');
const { createClipboardFileSource } = require('../../../client/clipboard-file-source');
const data = process.env.RDP_CLIPBOARD_ELECTRON_DATA;
const secret = process.env.RDP_CLIPBOARD_SOURCE_SECRET;
fs.mkdirSync(data, { recursive:true });
app.setPath('userData', data);
let window;
app.whenReady().then(() => {
  window = new BrowserWindow({ show:false, webPreferences:{ sandbox:true } });
  const source = createClipboardFileSource({ clipboard });
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.headers.authorization !== `Bearer ${secret}`) { res.writeHead(403).end(); return; }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { body += chunk; if (body.length > 8192) req.destroy(); });
    req.on('end', async () => {
      if (req.url === '/shutdown') {
        res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({value:true}));
        setTimeout(() => { server.closeAllConnections(); server.close(); window.destroy(); app.exit(0); }, 100);
        return;
      }
      try {
        const input = JSON.parse(body);
        const value = req.url === '/inspect' ? await source.inspect() : req.url === '/read' ?
          (await source.read(input.fileId, input.offset, input.size)).toString('base64') : (() => { throw new Error('Unknown action'); })();
        res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({ value }));
      } catch (error) { res.writeHead(400, {'content-type':'application/json'}).end(JSON.stringify({ error:error.message })); }
    });
  });
  server.listen(0, '127.0.0.1', () => fs.writeFileSync(process.env.RDP_CLIPBOARD_SOURCE_READY, String(server.address().port)));
}).catch(error => { console.error(error); app.exit(1); });
