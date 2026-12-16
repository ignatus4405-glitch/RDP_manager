'use strict';
// Isolated Windows CI only: real local Windows RDP endpoint and actual IronRDP
// WASM through the authenticated gateway. No credentials are logged.
const {test, after} = require('node:test'); const assert = require('node:assert/strict');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path'), crypto=require('node:crypto');
const http=require('node:http'), https=require('node:https'), express=require('express'), {WebSocket}=require('ws');
const useTls=process.env.RDP_S05_WSS_TEST==='1';
const cert=fs.readFileSync(path.join(__dirname,'../fixtures/rdp-test-cert.pem'));
const key=fs.readFileSync(path.join(__dirname,'../fixtures/rdp-test-key.pem'));
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rdp-windows-real-'));
process.env.RDP_MANAGER_DATA=dir; process.env.RDP_MANAGER_SECRET='isolated-ci-rdp-test';
const {db}=require('../../src/db'), {signToken}=require('../../src/auth'), router=require('../../src/api');
const {attachRdpGateway}=require('../../src/rdp-gateway');
after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true});});

test('real bidirectional Windows RDP clipboard file streams', {timeout:300000,skip:process.platform!=='win32'||process.env.RDP_S06_WINDOWS_TEST!=='1'||process.env.RDP_CLIPBOARD_WINDOWS_TEST!=='1'}, async t=>{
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
  let session, clipboardReady=false, remoteOffer, remoteText, remoteClipboardEvents=0, forceEvents=0, currentOffer=null;
  let sourceHostCleanup=async()=>{};
  const {createRdpFileTransfer}=require('../../../client/renderer/rdp-file-transfer');
  const contentRequests=[], clipboardTrace=[];
  const trace=(event, details={})=>{clipboardTrace.push({event,at:Date.now(),currentOffer,...details});if(clipboardTrace.length>30)clipboardTrace.shift();};
  function InstrumentedExtension(name,value) {
    if (name==='request_file_contents' && value.flags===2) { contentRequests.push({position:value.position,size:value.size}); trace('request',{position:value.position,size:value.size}); }
    if (name==='files_available_callback') {
      const callback=value;
      value=(files,clipDataId)=>{trace('remote-files',{count:files?.length ?? 0,clipDataId,files:Array.from(files||[]).map(f=>({name:f.name,path:f.path,isDirectory:f.isDirectory,size:f.size,lastModified:f.lastModified}))});return callback(files,clipDataId);};
    }
    if (name==='locks_expired_callback') {
      const callback=value;
      value=ids=>{trace('locks-expired',{ids:Array.from(ids||[])});return callback(ids);};
    }
    if (name==='file_contents_response_callback') {
      const callback=value;
      value=response=>{trace('response',{streamId:response.streamId,isError:response.isError,length:response.data?.length});return callback(response);};
    }
    return new iron.Extension(name,value);
  }
  const transfer=createRdpFileTransfer({getSession:()=>session,Extension:InstrumentedExtension,onStatus:()=>{},virtualClipboard:{publish:async offer=>{trace('publish',{count:offer.files.length});remoteOffer=offer;},clear:async()=>{trace('clear');remoteOffer=null;}}});
  const b=new iron.SessionBuilder();
  transfer.setup(b);
  b.forceClipboardUpdateCallback(()=>{
    clipboardReady=true;forceEvents++;trace('force-update');
    // Match the application's reoffer when CLIPRDR asks for local formats.
    if (session && currentOffer === 'text') {
      const text=new iron.ClipboardData();text.addText('text/plain','rdp-ci-local-text');
      void session.onClipboardPaste(text).catch(()=>{});
    } else if (session && currentOffer === 'file') {
      try { transfer.reoffer(); } catch {}
    }
  });
  b.remoteClipboardChangedCallback(data=>{
    remoteClipboardEvents++;
    if (!data || data.isEmpty()) return;
    for (const item of data.items()) if (item.mimeType()==='text/plain') remoteText=item.value();
  });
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
    // An interactive-only task runs on the remote user's RDP desktop rather
    // than in the CI runner's separate session; no credentials are logged.
    const work=path.join(process.env.PUBLIC,`rdp-clipboard-ci-${crypto.randomBytes(8).toString('hex')}`);
    const taskName=`RdpClipboardCi-${crypto.randomBytes(8).toString('hex')}`;
    fs.mkdirSync(work);
    const sizeMiB=Number(process.env.RDP_CLIPBOARD_TEST_SIZE_MIB || '2');
    assert.ok([2,16].includes(sizeMiB),'unsupported test file size');
    fs.writeFileSync(path.join(work,'size.txt'),String(sizeMiB));
    const explorerMode=process.env.RDP_CLIPBOARD_TEST_EXPLORER==='1';
    const folderMode=process.env.RDP_CLIPBOARD_TEST_FOLDER==='1';
    if (process.env.RDP_CLIPBOARD_PROGRESS_TEST==='1' && sizeMiB===16 && (!process.env.RDP_CLIPBOARD_NATIVE_HOST || process.env.RDP_CLIPBOARD_LOCAL_EXPLORER_TEST!=='1')) throw new Error('Progress test requires native clipboard host and local Explorer');
    if (folderMode && (!explorerMode || !process.env.RDP_CLIPBOARD_NATIVE_HOST || process.env.RDP_CLIPBOARD_LOCAL_EXPLORER_TEST !== '1')) throw new Error('Folder test requires both Explorer endpoints and native clipboard host');
    if (explorerMode) fs.writeFileSync(path.join(work,'explorer-mode'),'1');
    if (folderMode) fs.writeFileSync(path.join(work,'folder-mode'),'1');
    t.after(()=>{
      require('node:child_process').spawnSync('schtasks.exe',['/end','/tn',taskName],{stdio:'ignore'});
      require('node:child_process').spawnSync('schtasks.exe',['/delete','/tn',taskName,'/f'],{stdio:'ignore'});
      // Explorer and the scheduled worker can briefly retain or recreate files
      // while Windows releases handles; Node retries transient Windows errors.
      fs.rmSync(work,{recursive:true,force:true,maxRetries:12,retryDelay:250});
    });
    fs.copyFileSync(path.join(__dirname,'windows-rdp-clipboard-worker.ps1'),path.join(work,'worker.ps1'));
    fs.copyFileSync(path.join(__dirname,'windows-rdp-clipboard-reader.cs'),path.join(work,'reader.cs'));
    const launch=require('node:child_process').spawnSync('powershell.exe',[
      '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(__dirname,'windows-rdp-clipboard-launcher.ps1'),
      '-WorkDir',work,'-UserName',process.env.RDP_S06_USERNAME,'-TaskName',taskName
    ],{encoding:'utf8',timeout:30000});
    assert.equal(launch.status,0,`Failed to launch interactive clipboard worker: ${launch.stderr}`);
    const waitFor=async (condition,label,timeout=45000)=>{
      const deadline=Date.now()+timeout;
      while(Date.now()<deadline){
        const errorFile=path.join(work,'error.txt');
        if(fs.existsSync(errorFile)) throw new Error('Remote clipboard worker: '+fs.readFileSync(errorFile,'utf8')+`; client clipboard callbacks=${remoteClipboardEvents}; matching remote text=${remoteText==='rdp-ci-remote-text'}; force events=${forceEvents}`);
        if(runError) throw runError;
        if(stopped) throw new Error('RDP session ended while waiting for '+label);
        if(await condition()) return;
        await new Promise(r=>setTimeout(r,100));
      }
      throw new Error('Timed out waiting for '+label);
    };
    await waitFor(()=>fs.existsSync(path.join(work,'ready')),'remote worker');
    await new Promise(r=>setTimeout(r,1000));
    currentOffer='text';
    const text=new iron.ClipboardData();text.addText('text/plain','rdp-ci-local-text');
    await session.onClipboardPaste(text);
    await waitFor(()=>fs.existsSync(path.join(work,'text-received')),'local clipboard text',35000);
    currentOffer=null;
    await waitFor(()=>remoteText==='rdp-ci-remote-text','remote clipboard text',35000);
    fs.writeFileSync(path.join(work,'remote-text-received'),'done');
    console.log('Verified text clipboard in both directions');
    // File size exceeds even the configured 1 MiB WS message limit.
    const filename=path.join(dir,'offer.bin');const localBytes=crypto.randomBytes(sizeMiB*1024*1024+19);fs.writeFileSync(filename,localBytes);
    let reads=0;
    const file={name:'offer.bin',size:localBytes.length,lastModified:Date.now(),slice(start,end){
      return {arrayBuffer:async()=>{reads++;const handle=await fs.promises.open(filename,'r');try {const data=Buffer.alloc(end-start);const {bytesRead}=await handle.read(data,0,data.length,start);return data.subarray(0,bytesRead);}finally{await handle.close();}}};
    }};
    let localOffer=folderMode ? [
      {name:'local-folder',size:0,lastModified:Date.now(),isDirectory:true},
      {name:'sub',path:'local-folder',size:0,lastModified:Date.now(),isDirectory:true},
      {name:'empty',path:'local-folder',size:0,lastModified:Date.now(),isDirectory:true},
      {...file,name:'nested.bin',path:'local-folder\\sub'}
    ] : [file];
    if (folderMode && process.env.RDP_CLIPBOARD_SOURCE_TEST === '1') {
      const sourceParent=path.join(work,'local-source'), sourceRoot=path.join(sourceParent,'local-folder');
      fs.mkdirSync(path.join(sourceRoot,'sub'),{recursive:true});fs.mkdirSync(path.join(sourceRoot,'empty'));
      fs.writeFileSync(path.join(sourceRoot,'sub','nested.bin'),localBytes);
      const copy=require('node:child_process').spawn('powershell.exe',[
        '-NoProfile','-NonInteractive','-STA','-ExecutionPolicy','Bypass','-File',
        path.join(__dirname,'windows-rdp-clipboard-copy-source.ps1'),'-SourceParent',sourceParent,'-FolderName','local-folder'
      ],{windowsHide:true,stdio:['ignore','ignore','pipe']});
      t.after(()=>copy.kill());
      let copyError='';copy.stderr.on('data',data=>{copyError=(copyError+data.toString()).slice(-4096);});
      const copyExit=await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>{copy.kill();reject(new Error('Local Explorer copy timed out'));},60000);
        copy.once('error',error=>{clearTimeout(timer);reject(error);});
        copy.once('exit',code=>{clearTimeout(timer);resolve(code);});
      });
      assert.equal(copyExit,0,`Local Explorer copy failed: ${copyError}`);
      assert.ok(process.env.RDP_CLIPBOARD_ELECTRON_PATH,'Electron binary required for real clipboard source');
      const secret=crypto.randomBytes(24).toString('hex'), readyFile=path.join(work,'electron-ready');
      const host=require('node:child_process').spawn(process.env.RDP_CLIPBOARD_ELECTRON_PATH,[path.join(__dirname,'windows-rdp-clipboard-source-host.js')],{
        windowsHide:true,stdio:'ignore',env:{...process.env,RDP_CLIPBOARD_ELECTRON_DATA:path.join(work,'electron-profile'),RDP_CLIPBOARD_SOURCE_SECRET:secret,RDP_CLIPBOARD_SOURCE_READY:readyFile}
      });
      let hostError='', hostStopped=false, controlPort;
      const hostExited=new Promise(resolve=>{
        host.on('error',error=>{hostStopped=true;hostError=error.message;resolve();});
        host.on('exit',code=>{hostStopped=true;hostError=`exit ${code}`;resolve();});
      });
      sourceHostCleanup=async()=>{
        if (!hostStopped && controlPort) {
          try { await fetch(`http://127.0.0.1:${controlPort}/shutdown`,{method:'POST',headers:{authorization:`Bearer ${secret}`},signal:AbortSignal.timeout(3000)}); } catch {}
        }
        if (!hostStopped) await Promise.race([hostExited,new Promise(resolve=>setTimeout(resolve,3000))]);
        if (!hostStopped && host.pid) {
          require('node:child_process').spawnSync('taskkill.exe',['/pid',String(host.pid),'/t','/f'],{stdio:'ignore',timeout:5000});
          await Promise.race([hostExited,new Promise(resolve=>setTimeout(resolve,3000))]);
        }
      };
      await waitFor(()=>{
        if(hostStopped)throw new Error(`Electron clipboard source exited: ${hostError}`);
        return fs.existsSync(readyFile);
      },'Electron clipboard source',30000);
      const port=Number(fs.readFileSync(readyFile,'utf8'));assert.ok(Number.isInteger(port) && port>0 && port<=65535);controlPort=port;
      const request=async (action,values={})=>{
        const response=await fetch(`http://127.0.0.1:${port}/${action}`,{method:'POST',headers:{authorization:`Bearer ${secret}`,'content-type':'application/json'},body:JSON.stringify(values),signal:AbortSignal.timeout(30000)});
        const result=await response.json();if(!response.ok)throw new Error(result.error || 'Electron clipboard source failed');return result.value;
      };
      const snapshot=await request('inspect');
      assert.ok(snapshot?.files?.some(entry=>entry.name==='nested.bin' && entry.path==='local-folder\\sub'));
      assert.ok(snapshot.files.some(entry=>entry.name==='empty' && entry.isDirectory));
      localOffer=snapshot.files.map(entry=>({...entry,slice(start,end){return {arrayBuffer:async()=>{
        reads++;return Buffer.from(await request('read',{fileId:entry.id,offset:start,size:end-start}),'base64');
      }}}}));
      console.log('Verified local Explorer copy and Electron clipboard source');
    }
    currentOffer='file';
    const sendStarted=Date.now();
    transfer.offer(localOffer);
    if (explorerMode) {
      await waitFor(()=>fs.existsSync(path.join(work,'explorer-ready')),'Explorer window');
      const tx=new iron.InputTransaction(), key=iron.DeviceEvent;
      for(const event of [key.keyPressed(0x1d),key.keyPressed(0x2f),key.keyReleased(0x2f),key.keyReleased(0x1d)]) tx.addEvent(event);
      session.applyInputs(tx);
    }
    await waitFor(()=>fs.existsSync(path.join(work,'paste-complete')),'remote paste',120000);
    assert.ok(reads>0,'Windows did not request local file contents via CLIPRDR');
    assert.deepEqual(fs.readFileSync(path.join(work,'received.bin')),localBytes,'remote paste differs from local file');
    console.log(`Verified client-to-Windows ${folderMode?'Explorer folder paste':explorerMode?'Explorer paste':'OLE file stream'}: ${localBytes.length} bytes, ${reads} reads, ${Date.now()-sendStarted} ms`);
    currentOffer=null;
    fs.writeFileSync(path.join(work,'remote-offer-allowed'),'done');
    await waitFor(()=>fs.existsSync(path.join(work,'offered')),'remote file offer');
    const remoteName=folderMode?'nested.bin':'remote.bin';
    try {
      await waitFor(()=>remoteOffer?.files.some(file=>file.name===remoteName),'remote file descriptor');
    } catch (error) {
      // Only synthetic fixture names and protocol state, never file contents.
      console.log('Clipboard event trace: '+JSON.stringify(clipboardTrace));
      throw error;
    }
    const index=remoteOffer.files.findIndex(file=>file.name===remoteName);
    const expected=fs.readFileSync(folderMode?path.join(work,'remote-folder','sub','nested.bin'):path.join(work,'remote.bin'));
    if (folderMode) {
      assert.ok(remoteOffer.files.some(file=>file.name==='remote-folder' && file.isDirectory),'missing remote root directory');
      assert.ok(remoteOffer.files.some(file=>file.name==='empty' && file.isDirectory),'missing remote empty directory');
    }
    const receiveStarted=Date.now();
    const chunks=[];
    try {
      for(let pos=0;pos<expected.length;){
        const chunk=await remoteOffer.read(index,pos,Math.min(65536,expected.length-pos));
        assert.ok(chunk.length>0,'empty remote file chunk');chunks.push(Buffer.from(chunk));pos+=chunk.length;
      }
    } catch (error) {
      // Only generated fixture names and protocol state are recorded; never file contents or credentials.
      console.log('Clipboard event trace: '+JSON.stringify(clipboardTrace));
      throw error;
    }
    assert.deepEqual(Buffer.concat(chunks),expected,'remote file content received via CLIPRDR differs');
    assert.ok(contentRequests.some(request=>request.size===512*1024),'read-ahead did not request a 512 KiB block');
    assert.ok(contentRequests.length < chunks.length,'read-ahead did not reduce remote requests');
    console.log(`Verified Windows-to-client file stream: ${expected.length} bytes, ${chunks.length} chunks, ${contentRequests.length} remote requests, ${Date.now()-receiveStarted} ms`);
    if (process.env.RDP_CLIPBOARD_NATIVE_HOST) {
      // Exercise the same native Windows virtual clipboard bridge as the app.
      // The consumer is in the CI user's local desktop, not the RDP desktop.
      const {createWindowsVirtualClipboard}=require('../../../client/windows-virtual-clipboard');
      let nativeReads=0, nativeError, slowExplorerReads=false;
      const offer=remoteOffer;
      const bridge=createWindowsVirtualClipboard({executable:process.env.RDP_CLIPBOARD_NATIVE_HOST,sendRequest:request=>{
        nativeReads++;
        const read=()=>offer.read(request.index,request.position,request.size).then(
          bytes=>bridge.respond({token:request.token,requestId:request.requestId,bytes}),
          error=>{nativeError=error;bridge.respond({token:request.token,requestId:request.requestId,error:true});}
        );
        if (slowExplorerReads) setTimeout(read,80); else void read();
      }});
      t.after(()=>bridge.clear());
      const nativeStarted=Date.now();
      const clipboardToken=await bridge.publish(offer.files);
      bridge.activate(clipboardToken);
      await new Promise(resolve=>setTimeout(resolve,200));
      assert.equal(nativeReads,0,'Native clipboard eagerly fetched file data before paste');
      if (!folderMode) {
        const output=path.join(work,'native-local.bin');
        assert.ok(process.env.RDP_CLIPBOARD_NATIVE_CONSUMER,'native clipboard consumer is required');
        const consumer=require('node:child_process').spawn(process.env.RDP_CLIPBOARD_NATIVE_CONSUMER,[output],{windowsHide:true,stdio:['ignore','pipe','pipe']});
        t.after(()=>consumer.kill());
        let stderr='';consumer.stderr.on('data',data=>{stderr=(stderr+data.toString()).slice(-4096);});
        const exit=await new Promise((resolve,reject)=>{
          const timer=setTimeout(()=>{consumer.kill();reject(new Error('Local native OLE consumer timed out'));},120000);
          consumer.once('error',error=>{clearTimeout(timer);reject(error);});
          consumer.once('exit',code=>{clearTimeout(timer);resolve(code);});
        });
        assert.ifError(nativeError);assert.equal(exit,0,`Local native clipboard consumer failed: ${stderr}; bridge active=${bridge.isActive()}; descriptors=${JSON.stringify(offer.files.map(file=>({name:file.name,size:file.size,isDirectory:file.isDirectory})))}`);
        assert.ok(nativeReads>0,'Native clipboard did not request remote bytes');
        assert.deepEqual(fs.readFileSync(output),expected,'native clipboard stream differs from remote file');
        if (process.env.RDP_CLIPBOARD_MANAGED_TEST === '1') {
          const managedStarted=Date.now();
          const managedOutput=path.join(work,'managed-local.bin');
          const managed=require('node:child_process').spawn('powershell.exe',[
            '-NoProfile','-NonInteractive','-STA','-ExecutionPolicy','Bypass','-File',
            path.join(__dirname,'windows-rdp-clipboard-managed-consumer.ps1'),'-Reader',path.join(work,'reader.cs'),'-OutputPath',managedOutput
          ],{windowsHide:true,stdio:['ignore','ignore','pipe']});
          t.after(()=>managed.kill());
          let managedStderr='';managed.stderr.on('data',data=>{managedStderr=(managedStderr+data.toString()).slice(-4096);});
          const managedExit=await new Promise((resolve,reject)=>{
            const timer=setTimeout(()=>{managed.kill();reject(new Error('Managed OLE consumer timed out'));},120000);
            managed.once('error',error=>{clearTimeout(timer);reject(error);});
            managed.once('exit',code=>{clearTimeout(timer);resolve(code);});
          });
          assert.equal(managedExit,0,`Managed OLE consumer failed: ${managedStderr}`);
          assert.deepEqual(fs.readFileSync(managedOutput),expected,'managed clipboard stream differs from remote file');
          console.log(`Verified Windows-to-client managed OLE clipboard: ${expected.length} bytes, ${Date.now()-managedStarted} ms`);
        }
      }
      const progressTest=process.env.RDP_CLIPBOARD_PROGRESS_TEST==='1' && sizeMiB===16 && !folderMode;
      if (process.env.RDP_CLIPBOARD_LOCAL_EXPLORER_TEST === '1' && (sizeMiB === 2 || progressTest)) {
        let monitor;
        if (progressTest) {
          monitor=require('node:child_process').spawn('powershell.exe',[
            '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',
            path.join(__dirname,'windows-rdp-clipboard-progress-monitor.ps1'),'-WorkDir',work
          ],{windowsHide:true,stdio:'ignore'});
          t.after(()=>monitor.kill());
          await waitFor(()=>fs.existsSync(path.join(work,'monitor-ready')),'Explorer progress monitor',30000);
          slowExplorerReads=true;
        }
        const readsBefore=nativeReads, pasteStarted=Date.now();
        const explorer=require('node:child_process').spawn('powershell.exe',[
          '-NoProfile','-NonInteractive','-STA','-ExecutionPolicy','Bypass','-File',
          path.join(__dirname,'windows-rdp-clipboard-local-explorer.ps1'),'-WorkDir',work,'-ExpectedSize',String(expected.length),
          ...(folderMode?['-FolderMode']:[]),...(progressTest?['-ProbeProgress']:[])
        ],{windowsHide:true,stdio:['ignore','ignore','pipe']});
        t.after(()=>explorer.kill());
        let explorerError='';explorer.stderr.on('data',data=>{explorerError=(explorerError+data.toString()).slice(-4096);});
        const explorerExit=await new Promise((resolve,reject)=>{
          const timer=setTimeout(()=>{explorer.kill();reject(new Error('Local Explorer paste timed out'));},120000);
          explorer.once('error',error=>{clearTimeout(timer);reject(error);});
          explorer.once('exit',code=>{clearTimeout(timer);resolve(code);});
        });
        assert.ifError(nativeError);assert.equal(explorerExit,0,`Local Explorer paste failed: ${explorerError}`);
        assert.ok(nativeReads>readsBefore,'Local Explorer did not request remote file contents');
        assert.deepEqual(fs.readFileSync((folderMode?path.join(work,'local-paste','remote-folder','sub','nested.bin'):path.join(work,'local-paste','remote.bin'))),expected,'local Explorer paste differs from remote file');
        if (folderMode) assert.ok(fs.statSync(path.join(work,'local-paste','remote-folder','empty')).isDirectory(),'local paste omitted empty directory');
        if (progressTest) {
          slowExplorerReads=false;
          fs.writeFileSync(path.join(work,'monitor-stop'),'stop');
          await waitFor(()=>fs.existsSync(path.join(work,'monitor-result')),'Explorer progress monitor result',30000);
          const {interpretProgressProbe}=require('./windows-rdp-clipboard-progress-result');
          const observation=interpretProgressProbe(fs.readFileSync(path.join(work,'monitor-result'),'utf8'));
          console.log(`Observed local Explorer progress monitor: ${JSON.stringify(observation)}`);
        }
        console.log(`Verified Windows-to-client ${folderMode?'Explorer folder paste':'Explorer paste'}: ${expected.length} bytes, ${nativeReads-readsBefore} reads, ${Date.now()-pasteStarted} ms`);
      }
      bridge.clear(clipboardToken);
      if (!folderMode) console.log(`Verified Windows-to-client native OLE clipboard: ${expected.length} bytes, ${nativeReads} reads, ${Date.now()-nativeStarted} ms`);
    }
    fs.writeFileSync(path.join(work,'done'),'done');
    assert.ifError(runError);assert.equal(stopped,false,'RDP session ended during file transfer');
  } finally {
    await sourceHostCleanup();
    transfer.reset();session.shutdown();
    await Promise.race([running,new Promise((_,reject)=>setTimeout(()=>reject(new Error('RDP shutdown timed out')),5000))]);
  }
});
