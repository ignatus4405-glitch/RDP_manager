'use strict';
// Full authenticated API + RDCleanPath gateway against a small RDP/TLS peer.
// The peer is a protocol stub, not a substitute for a Windows RDP test.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const net = require('node:net'); const tls = require('node:tls'); const http = require('node:http');
const express = require('express'); const {WebSocket} = require('ws');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdp-cert-integration-'));
process.env.RDP_MANAGER_DATA = dir; process.env.RDP_MANAGER_SECRET = 'integration-test-secret';
const {db} = require('../src/db');
const {signToken} = require('../src/auth');
const {attachRdpGateway, buildRDCleanPathError} = require('../src/rdp-gateway');
const router = require('../src/api');
const context = name => tls.createSecureContext({key:fs.readFileSync(path.join(__dirname, `fixtures/rdp-integration-${name}-key.pem`)), cert:fs.readFileSync(path.join(__dirname, `fixtures/rdp-integration-${name}-cert.pem`))});
const der = (tag, b) => Buffer.concat([Buffer.from([tag, b.length]),b]);
const integer = n => der(2, Buffer.from([n >> 8, n & 255]));
const req = (dest, x224) => der(0x30,Buffer.concat([der(0xa0,integer(3390)),der(0xa2,der(0x0c,Buffer.from(dest))),der(0xa6,der(4,x224))]));

test('API approval gates the exact gateway TLS socket; replacement and revocation fail closed', {timeout:15000}, async t => {
  let currentContext = context('a'); let records = []; const peers = new Set(); let gate = null, wasmReceived = null;
  const rdp = net.createServer(socket => {
    socket.once('data', data => {
      const record = {x224:Buffer.from(data), payload:[]}; records.push(record);
      const proceed = () => {
        socket.write(Buffer.from('030000130ed000000000000200080002000000','hex'));
        const peer = new tls.TLSSocket(socket, {isServer:true, secureContext:currentContext}); peers.add(peer);
        peer.on('data', b => {record.payload.push(Buffer.from(b)); if (wasmReceived) { const done=wasmReceived; wasmReceived=null; done(); peer.destroy(); }}); peer.on('error',()=>{}); peer.on('close',()=>peers.delete(peer));
      };
      if (gate) { const waiting=gate; gate=null; waiting(proceed); } else proceed();
    }); socket.on('error',()=>{});
  });
  await new Promise(resolve => rdp.listen(0,'127.0.0.1',resolve));
  const app = express(); app.use(express.json()); app.use('/api',router);
  const server = http.createServer(app); const wss = attachRdpGateway(server);
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(async () => { for (const s of wss.clients) s.terminate(); for (const s of peers) s.destroy(); await new Promise(r=>wss.close(r)); await new Promise(r=>server.close(r)); await new Promise(r=>rdp.close(r)); db.close(); fs.rmSync(dir,{recursive:true,force:true}); });
  const userId = Number(db.prepare("INSERT INTO users(username,password_hash,role) VALUES('tester','x','admin')").run().lastInsertRowid);
  const connectionId = Number(db.prepare("INSERT INTO connections(type,name,address,port) VALUES('rdp','stub','127.0.0.1',?)").run(rdp.address().port).lastInsertRowid);
  const token = signToken({sub:userId,username:'tester',role:'admin',ver:0});
  const base=`http://127.0.0.1:${server.address().port}`;
  const post = (route,body, auth=token) => fetch(base+'/api'+route,{method:'POST',headers:{'content-type':'application/json',...(auth?{authorization:`Bearer ${auth}`}:{})},body:JSON.stringify(body)});
  assert.equal((await post('/rdp/certificate/inspect',{connection_id:connectionId},null)).status,401);
  const inspect = async () => (await post('/rdp/certificate/inspect',{connection_id:connectionId,host:'attacker.invalid'})).json();
  const confirm = challenge => post('/rdp/certificate/confirm',{connection_id:connectionId,challenge});
  const x224 = Buffer.from('030000130ee000000000000100080003000000','hex');
  const cookie = Buffer.from('Cookie: mstshash=secret-user\r\n');
  const dirty=Buffer.concat([x224.subarray(0,11),cookie,x224.subarray(11)]); dirty.writeUInt16BE(dirty.length,2); dirty[4]=dirty.length-5;
  const gateway = async (auth=token) => {
    const ticket = await (await post('/rdp/ticket',{connection_id:connectionId},auth)).json();
    const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws/rdp?ticket=${ticket.ticket}`);
    await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);});
    const reply = new Promise((resolve,reject)=>{ws.once('message',resolve);ws.once('error',reject);});
    ws.send(req(`127.0.0.1:${rdp.address().port}`,dirty));
    return {ws, reply:await reply};
  };
  let probe = await inspect(); assert.equal(probe.decision,'confirm'); assert.equal(probe.host,'127.0.0.1');
  assert.match(probe.fingerprint,/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/);
  let blocked=await gateway(); assert.deepEqual(blocked.reply,buildRDCleanPathError(1,403)); blocked.ws.terminate();
  assert.equal((await confirm(probe.challenge)).status,200);
  assert.equal((await confirm(probe.challenge)).status,409);
  assert.equal((await inspect()).decision,'accept');
  let accepted=await gateway(); assert.notDeepEqual(accepted.reply,buildRDCleanPathError(1,403));
  const last=records.at(-1); assert.deepEqual(last.x224,x224); assert.equal(last.x224.includes(Buffer.from('secret-user')),false);
  accepted.ws.send(Buffer.from('relay-marker')); await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(Buffer.concat(last.payload).toString(),'relay-marker'); accepted.ws.terminate();
  // Drive the real IronRDP WASM across the verified gateway up to its first
  // post-TLS protocol message; the stub then closes instead of logging in.
  globalThis.WebSocket=WebSocket; globalThis.CanvasRenderingContext2D=class {}; globalThis.Window=class {}; globalThis.window=new Window();
  window.performance=globalThis.performance; window.location={href:'http://localhost/',search:'',hostname:'localhost',port:'',protocol:'http:'};
  const iron=await import('ironrdp-wasm');
  await iron.default({module_or_path:fs.readFileSync(path.join(path.dirname(require.resolve('ironrdp-wasm')),'rdp_client_bg.wasm'))});
  const ticket=(await (await post('/rdp/ticket',{connection_id:connectionId})).json()).ticket;
  const canvas={width:1280,height:720,getContext(){return new CanvasRenderingContext2D();}};
  const builder=new iron.SessionBuilder(); builder.username('wasm-user'); builder.password('wasm-test-password');
  builder.destination(`127.0.0.1:${rdp.address().port}`); builder.authToken('none'); builder.proxyAddress(`ws://127.0.0.1:${server.address().port}/ws/rdp?ticket=${ticket}`);
  builder.desktopSize(new iron.DesktopSize(1280,720)); builder.renderCanvas(canvas); builder.setCursorStyleCallbackContext(canvas); builder.setCursorStyleCallback(()=>{});
  builder.extension(new iron.Extension('enable_credssp',true));
  const sawWasm=new Promise(resolve=>{wasmReceived=resolve;}); const wasmResult=builder.connect().catch(err=>err);
  let deadline; try { await Promise.race([sawWasm,new Promise((_,reject)=>{deadline=setTimeout(()=>reject(new Error('IronRDP did not reach post-TLS negotiation')),5000);})]); }
  finally {clearTimeout(deadline);}
  assert.deepEqual(records.at(-1).x224,Buffer.from('030000130ee00000000000010008000b000000','hex'));
  assert.ok(records.at(-1).payload.length>0); assert.ok(await wasmResult);
  // DB modifications while the real handshake is paused must be observed after TLS.
  let release; const atPeer = new Promise(resolve => {gate = proceed => {release=proceed; resolve();};});
  const inFlight = gateway(); await atPeer;
  db.prepare('UPDATE connections SET address=? WHERE id=?').run('localhost',connectionId); release();
  blocked=await inFlight; assert.deepEqual(blocked.reply,buildRDCleanPathError(1,403)); blocked.ws.terminate();
  assert.equal(records.at(-1).payload.length,0);
  db.prepare('UPDATE connections SET address=? WHERE id=?').run('127.0.0.1',connectionId);
  // Revocation through a separate SQLite connection emits no in-process event.
  // The gateway must recheck the bound session after the asynchronous handshake.
  const sessions=require('../src/auth-session-runtime').sessions;
  const bound=sessions.create(userId,0,Date.now()+60000);assert.ok(bound);
  const boundToken=signToken({sub:userId,ver:0,sid:bound.id});
  const sessionPeer=new Promise(resolve=>{gate=proceed=>{release=proceed;resolve();};});
  const sessionFlight=gateway(boundToken);await sessionPeer;
  const otherDb=new (require('node:sqlite').DatabaseSync)(path.join(dir,'rdp-manager.db'));
  try {assert.equal(otherDb.prepare('DELETE FROM auth_sessions WHERE id=? AND user_id=?').run(bound.id,userId).changes,1);} finally {otherDb.close();}
  release();blocked=await sessionFlight;assert.deepEqual(blocked.reply,buildRDCleanPathError(1,403));blocked.ws.terminate();
  assert.equal(records.at(-1).payload.length,0);
  const probePeer = new Promise(resolve => {gate = proceed => {release=proceed; resolve();};});
  const pendingProbe=inspect(); await probePeer;
  db.prepare('UPDATE users SET token_version=1 WHERE id=?').run(userId); release();
  assert.notEqual((await pendingProbe).decision, 'confirm');
  db.prepare('UPDATE users SET token_version=0 WHERE id=?').run(userId);
  currentContext=context('b'); blocked=await gateway(); assert.deepEqual(blocked.reply,buildRDCleanPathError(1,403)); blocked.ws.terminate();
  assert.equal(records.at(-1).payload.length,0);
  probe=await inspect(); assert.equal(probe.decision,'confirm'); assert.equal(probe.reason,'certificate_changed');
  db.prepare('UPDATE users SET token_version=1 WHERE id=?').run(userId);
  assert.equal((await confirm(probe.challenge)).status,401);
  db.prepare('UPDATE users SET token_version=0 WHERE id=?').run(userId);
  db.prepare('UPDATE connections SET address=? WHERE id=?').run('localhost',connectionId);
  assert.equal((await confirm(probe.challenge)).status,409);
  db.prepare('UPDATE connections SET address=? WHERE id=?').run('127.0.0.1',connectionId);
  probe=await inspect(); assert.equal(probe.reason,'certificate_changed');
  assert.equal((await confirm(probe.challenge)).status,200);
  accepted=await gateway(); assert.notDeepEqual(accepted.reply,buildRDCleanPathError(1,403)); accepted.ws.terminate();
  const secondId=Number(db.prepare("INSERT INTO users(username,password_hash,role) VALUES('other','x','employee')").run().lastInsertRowid);
  const other=signToken({sub:secondId,username:'other',role:'employee',ver:0});
  const second=await (await post('/rdp/certificate/inspect',{connection_id:connectionId},other)).json();
  assert.equal(second.decision,'confirm');
  assert.equal((await post('/rdp/certificate/confirm',{connection_id:connectionId,challenge:second.challenge},token)).status,409);
  const fresh=await (await post('/rdp/certificate/inspect',{connection_id:connectionId},other)).json();
  db.prepare('DELETE FROM connections WHERE id=?').run(connectionId);
  assert.equal((await post('/rdp/certificate/confirm',{connection_id:connectionId,challenge:fresh.challenge},other)).status,409);
});
