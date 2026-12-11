'use strict';
// Isolated Windows CI only: real local Windows RDP endpoint and actual IronRDP
// WASM through the authenticated gateway. No credentials are logged.
const {test, after} = require('node:test'); const assert = require('node:assert/strict');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path');
const http=require('node:http'), https=require('node:https'), express=require('express'), {WebSocket}=require('ws');
const useTls=process.env.RDP_S05_WSS_TEST==='1';
const cert=fs.readFileSync(path.join(__dirname,'../fixtures/rdp-test-cert.pem'));
const key=fs.readFileSync(path.join(__dirname,'../fixtures/rdp-test-key.pem'));
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rdp-windows-real-'));
process.env.RDP_MANAGER_DATA=dir; process.env.RDP_MANAGER_SECRET='isolated-ci-rdp-test';
const {db}=require('../../src/db'), {signToken}=require('../../src/auth'), router=require('../../src/api');
const {attachRdpGateway}=require('../../src/rdp-gateway');
after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true});});

test('real Windows RDP TLS approval and IronRDP login via gateway', {timeout:90000,skip:process.platform!=='win32'||process.env.RDP_S06_WINDOWS_TEST!=='1'}, async t=>{
  const user=Number(db.prepare("INSERT INTO users(username,password_hash,role) VALUES('ci','x','admin')").run().lastInsertRowid);
  const id=Number(db.prepare("INSERT INTO connections(type,name,address,port) VALUES('rdp','local Windows','127.0.0.1',3389)").run().lastInsertRowid);
  const app=express();app.use(express.json());app.use('/api',router);const server=useTls ? https.createServer({cert,key},app) : http.createServer(app); const wss=attachRdpGateway(server);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{for(const s of wss.clients)s.terminate();await new Promise(r=>wss.close(r));await new Promise(r=>server.close(r));});
  const token=signToken({sub:user,username:'ci',role:'admin',ver:0});
  const base=`${useTls?'https':'http'}://127.0.0.1:${server.address().port}`;
  const post=(route,body)=>{
    if (!useTls) return fetch(base+'/api'+route,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${token}`},body:JSON.stringify(body)});
    return new Promise((resolve,reject)=>{
      const req=https.request(base+'/api'+route,{method:'POST',ca:cert,servername:'localhost',headers:{'content-type':'application/json',authorization:`Bearer ${token}`}},res=>{
        let data='';res.setEncoding('utf8');res.on('data',chunk=>data+=chunk);res.on('end',()=>resolve({status:res.statusCode,json:async()=>JSON.parse(data)}));
      });req.on('error',reject);req.end(JSON.stringify(body));
    });
  };
  const res=await post('/rdp/certificate/inspect',{connection_id:id}); assert.equal(res.status,200);
  const inspect=await res.json();
  if (!['accept','confirm'].includes(inspect.decision)) {
    const {performRDPHandshake}=require('../../src/rdp-gateway');
    const {PROBE_X224}=require('../../src/rdp-certificate-service');
    const {X509Certificate}=require('node:crypto');
    const {tlsSocket}=await performRDPHandshake('127.0.0.1',3389,PROBE_X224);
    const peer=tlsSocket.getPeerCertificate(true);const cert=new X509Certificate(peer.raw);
    const details={reason:inspect.reason,tlsError:tlsSocket.authorizationError,issuerMatches:cert.checkIssued(cert),signatureMatches:cert.verify(cert.publicKey),selfIssuer:peer.issuerCertificate===peer};
    tlsSocket.destroy(); assert.fail('Windows certificate diagnostics: '+JSON.stringify(details));
  }
  assert.equal(inspect.decision, 'confirm', 'The runner should use a self-signed Windows RDP certificate');
  if(inspect.decision==='confirm'){
    assert.match(inspect.fingerprint,/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/);
    assert.equal((await post('/rdp/certificate/confirm',{connection_id:id,challenge:inspect.challenge})).status,200);
  }
  globalThis.WebSocket=useTls ? class TrustedTestWebSocket extends WebSocket { constructor(url, protocols) { super(url, protocols, {ca:cert,servername:'localhost'}); } } : WebSocket;
  let frameCount=0;
  globalThis.ImageData=class {constructor(data,width,height){this.data=data;this.width=width;this.height=height;}};
  globalThis.CanvasRenderingContext2D=class {putImageData(){frameCount++;}};globalThis.Window=class {};globalThis.window=new Window();
  window.performance=globalThis.performance;window.location={href:'http://localhost/',search:'',hostname:'localhost',port:'',protocol:'http:'};
  const iron=await import('ironrdp-wasm');
  await iron.default({module_or_path:fs.readFileSync(path.join(path.dirname(require.resolve('ironrdp-wasm')),'rdp_client_bg.wasm'))});
  const ticket=(await (await post('/rdp/ticket',{connection_id:id})).json()).ticket;
  const canvas={width:1024,height:768,getContext(){return new CanvasRenderingContext2D();}};
  let session, clipboardReady=false;
  const {createRdpFileTransfer}=require('../../../client/renderer/rdp-file-transfer');
  const transfer=createRdpFileTransfer({getSession:()=>session,Extension:iron.Extension,onStatus:()=>{}});
  const b=new iron.SessionBuilder();
  transfer.setup(b);
  b.forceClipboardUpdateCallback(()=>{clipboardReady=true;});
  b.remoteClipboardChangedCallback(()=>{});
  b.username(process.env.RDP_S06_USERNAME);b.password(process.env.RDP_S06_PASSWORD);
  b.destination('127.0.0.1:3389');b.authToken('none');b.proxyAddress(`${useTls?'wss':'ws'}://127.0.0.1:${server.address().port}/ws/rdp?ticket=${ticket}`);
  b.desktopSize(new iron.DesktopSize(1024,768));b.renderCanvas(canvas);b.setCursorStyleCallbackContext(canvas);b.setCursorStyleCallback(()=>{});
  b.extension(new iron.Extension('enable_credssp',true));
  session=await b.connect();assert.ok(session);
  let stopped=false, runError;
  const running=session.run().then(()=>{stopped=true;},error=>{stopped=true;runError=error;});
  try {
    const deadline=Date.now()+30000;
    while ((!clipboardReady || !frameCount) && !stopped && Date.now()<deadline) await new Promise(r=>setTimeout(r,100));
    assert.ifError(runError);
    assert.equal(stopped,false,'RDP session ended before desktop and clipboard were ready');
    assert.ok(clipboardReady,'Windows CLIPRDR did not initialize');
    assert.ok(frameCount>0,'Windows desktop did not render a frame');
    console.log(`Verified Windows RDP desktop and CLIPRDR over ${useTls?'HTTPS/WSS':'HTTP/WS'}`);
    // Publish a real file larger than the configured 1 MiB message limit. This
    // exercises file offer negotiation, not the remote paste or file bytes.
    const filename=path.join(dir,'offer.bin');fs.writeFileSync(filename,Buffer.alloc(2*1024*1024,0x5a));
    const file={name:'offer.bin',size:fs.statSync(filename).size,lastModified:Date.now(),slice(start,end){
      return {arrayBuffer:async()=>{const handle=await fs.promises.open(filename,'r');try {const data=Buffer.alloc(end-start);const {bytesRead}=await handle.read(data,0,data.length,start);return data.subarray(0,bytesRead);}finally{await handle.close();}}};
    }};
    transfer.offer([file]);
    await new Promise(r=>setTimeout(r,2000));
    assert.ifError(runError);assert.equal(stopped,false,'RDP session ended after file offer');
  } finally {
    transfer.reset();session.shutdown();
    await Promise.race([running,new Promise((_,reject)=>setTimeout(()=>reject(new Error('RDP shutdown timed out')),5000))]);
  }
});
