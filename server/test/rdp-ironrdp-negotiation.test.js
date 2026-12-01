'use strict';
// Exercise the actual pinned IronRDP WASM to capture its initial RDCleanPath
// request. Browser APIs are minimal Node substitutes; this is not a GUI test.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const path = require('node:path'); const os = require('node:os');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-ironrdp-test-'));
process.env.RDP_MANAGER_DATA = dataDir; process.env.RDP_MANAGER_SECRET = 'ironrdp-test-secret';
const {WebSocket, WebSocketServer} = require('ws');
const {parseRDCleanPathRequest} = require('../src/rdp-gateway');
const {sanitizeX224Request} = require('../src/rdp-x224');
const {db} = require('../src/db');

test('actual IronRDP WASM negotiation is accepted and its login cookie is stripped', {timeout:10000}, async t => {
  globalThis.WebSocket = WebSocket;
  globalThis.CanvasRenderingContext2D = class {};
  globalThis.Window = class {};
  globalThis.window = new Window();
  window.performance = globalThis.performance;
  window.location = {href:'http://localhost/',search:'',hostname:'localhost',port:'',protocol:'http:'};
  const iron = await import('ironrdp-wasm');
  const wasm = path.join(path.dirname(require.resolve('ironrdp-wasm')), 'rdp_client_bg.wasm');
  await iron.default({module_or_path:fs.readFileSync(wasm)});
  const wss = new WebSocketServer({host:'127.0.0.1',port:0});
  await new Promise(resolve=>wss.once('listening',resolve));
  t.after(async()=> {for (const socket of wss.clients) socket.terminate(); await new Promise(resolve=>wss.close(resolve)); db.close(); fs.rmSync(dataDir,{recursive:true,force:true});});
  const captured = new Promise(resolve=>wss.once('connection',socket=>socket.once('message',data=>{resolve(Buffer.from(data)); socket.close();})));
  const canvas = {width:1280,height:720,getContext(){return new CanvasRenderingContext2D();}};
  const builder = new iron.SessionBuilder();
  builder.username('user-secret-marker'); builder.password('password-secret-marker');
  builder.destination('localhost:3389'); builder.authToken('none'); builder.proxyAddress(`ws://127.0.0.1:${wss.address().port}`);
  builder.desktopSize(new iron.DesktopSize(1280,720)); builder.renderCanvas(canvas);
  builder.setCursorStyleCallbackContext(canvas); builder.setCursorStyleCallback(()=>{});
  builder.extension(new iron.Extension('enable_credssp',true));
  const result = builder.connect().then(()=>null,err=>err);
  const request = parseRDCleanPathRequest(await captured);
  const raw = request.x224ConnectionRequest, sanitized = sanitizeX224Request(raw);
  assert.equal(request.destination,'localhost:3389');
  assert.ok(raw.includes(Buffer.from('user-secret-marker')));
  assert.equal(sanitized.includes(Buffer.from('user-secret-marker')),false);
  assert.equal(sanitized.includes(Buffer.from('password-secret-marker')),false);
  assert.equal(sanitized.readUInt32LE(15),0x0b);
  assert.ok(await result); // mock peer closes without completing RDCleanPath
});
