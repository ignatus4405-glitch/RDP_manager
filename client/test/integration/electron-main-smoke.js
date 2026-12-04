'use strict';
// Exercise actual application main.js, renderer and preload on a disposable
// Windows runner. This is a smoke test, not a substitute for RDP/SFTP GUI tests.
const {app,BrowserWindow,dialog}=require('electron');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const manager=process.env.RDP_S09_MANAGER==='1';
if(manager) process.argv.push('--server-manager');
const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rdp-main-ipc-'));
const foreignFile=path.join(directory,'foreign.html');fs.writeFileSync(foreignFile,'<!doctype html><title>Foreign</title>');
let main, foreign, sshServer, originChild;
// This dedicated loopback test automatically accepts its ephemeral SSH key.
if (!manager) dialog.showMessageBox = async () => ({response:1});
const timeout=setTimeout(()=>{console.error('Main Electron IPC smoke timed out');app.exit(1);},45000);
function cleanup(code){clearTimeout(timeout);originChild?.kill();sshServer?.close();foreign?.destroy();main?.destroy();try{fs.rmSync(directory,{recursive:true,force:true});}catch{}app.exit(code);}
app.once('browser-window-created',(_event,window)=>{
  main=window;
  window.webContents.once('did-finish-load',async()=>{
    try {
      const result=await window.webContents.executeJavaScript(`(async()=>({
        version:await window.rdpManager.version(),state:await window.rdpManager.updates.state(),
        service:typeof window.rdpManager.server, ssh:typeof window.rdpManager.ssh,
        button:!!document.getElementById(${JSON.stringify(manager?'btnStart':'btnLogin')}),
        status:window.rdpManager.server ? await window.rdpManager.server.status() : null,
        clipboard:window.rdpManager.readClipboard ? typeof await window.rdpManager.readClipboard() : null,
        virtual:window.rdpManager.fileTransfer ? typeof await window.rdpManager.fileTransfer.virtualAvailable() : null
      }))()`);
      assert.equal(result.version,app.getVersion());assert.ok(result.state);assert.equal(result.button,true);
      if(manager){assert.equal(result.service,'object');assert.equal(result.ssh,'undefined');assert.equal(typeof result.status,'object');}
      else {
        assert.equal(result.service,'undefined');assert.equal(result.ssh,'object');assert.equal(result.clipboard,'string');assert.equal(result.virtual,'boolean');
        // The runner is disposable; restore its clipboard after exercising both IPC calls.
        const clipboardRoundtrip=await window.webContents.executeJavaScript(`(async()=>{const old=await window.rdpManager.readClipboard(); try {await window.rdpManager.writeClipboard('s09-clipboard-marker'); return await window.rdpManager.readClipboard();} finally {await window.rdpManager.writeClipboard(old);}})()`);
        assert.equal(clipboardRoundtrip,'s09-clipboard-marker');
        // Verify actual Chromium's HTTP POST and WebSocket Origin agree for
        // the file-backed sandboxed application; the server is local and uses no secrets.
        const http=require('node:http'), {WebSocketServer}=require('ws');let postOrigin,wsOrigin;
        const originServer=http.createServer((req,res)=>{res.setHeader('Access-Control-Allow-Origin','*');res.setHeader('Access-Control-Allow-Headers','content-type');
          if(req.method==='POST')postOrigin=req.headers.origin;res.writeHead(200);res.end('{}');});
        const originWss=new WebSocketServer({server:originServer});originWss.on('connection',(ws,req)=>{wsOrigin=req.headers.origin;ws.close();});
        await new Promise(resolve=>originServer.listen(0,'127.0.0.1',resolve));
        try {
          const port=originServer.address().port;
          await window.webContents.executeJavaScript(`(async()=>{await fetch('http://127.0.0.1:${port}/',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});await new Promise((resolve,reject)=>{const ws=new WebSocket('ws://127.0.0.1:${port}/');ws.onopen=resolve;ws.onerror=reject;});})()`);
          assert.equal(postOrigin,undefined);assert.equal(wsOrigin,'file://');
        } finally {for(const ws of originWss.clients)ws.terminate();await new Promise(resolve=>originWss.close(resolve));await new Promise(resolve=>originServer.close(resolve));}
        // Exercise actual authenticated API and gateway from a file-backed
        // Electron renderer. No remote RDP connection or real credentials used.
        const {fork}=require('node:child_process');
        originChild=fork(path.join(__dirname,'rdp-origin-server.js'),[],{execPath:'node',stdio:['ignore','pipe','pipe','ipc']});
        let childError='';originChild.stderr.on('data',chunk=>{childError=(childError+chunk).slice(-4000);});
        const originConfig=await new Promise((resolve,reject)=>{originChild.once('message',resolve);originChild.once('exit',code=>reject(new Error(`Origin test server exited ${code}: ${childError}`)));originChild.once('error',reject);});
        const originResult=await window.webContents.executeJavaScript(`(async()=>{
          const config=${JSON.stringify(originConfig)};
          const response=await fetch('http://127.0.0.1:'+config.port+'/api/rdp/ticket',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+config.token},body:JSON.stringify({connection_id:config.id})});
          if(!response.ok)throw new Error('Ticket HTTP '+response.status);
          const {ticket}=await response.json();
          return await new Promise((resolve,reject)=>{const ws=new WebSocket('ws://127.0.0.1:'+config.port+'/ws/rdp?ticket='+ticket);ws.onopen=()=>{ws.close();resolve(true);};ws.onerror=()=>reject(new Error('Origin gateway WebSocket failed'));});
        })()`);
        assert.equal(originResult,true);
        await new Promise((resolve,reject)=>{originChild.once('exit',code=>code===0?resolve():reject(new Error(`Origin server stop ${code}: ${childError}`)));originChild.send('stop');});originChild=null;
        const {generateKeyPairSync}=require('node:crypto');const {Server}=require('ssh2');
        const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs1',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}});
        const remoteFiles=new Map([['/marker.txt',Buffer.from('remote marker')]]);
        fs.writeFileSync(path.join(directory,'upload.txt'),'local marker');
        sshServer=new Server({hostKeys:[privateKey]},client=>{client.on('error',()=>{});client.on('authentication',ctx=>ctx.method==='password'&&ctx.username==='ci-user'&&ctx.password==='ci-password'?ctx.accept():ctx.reject());
          client.on('ready',()=>client.on('session',accept=>{const session=accept();session.on('pty',accept=>accept());session.on('shell',accept=>{const stream=accept();stream.on('data',data=>stream.write(data));});
            session.on('sftp',accept=>{const s=accept();let read=false,serial=0;const handles=new Map();
              const attrs=content=>({mode:0o100644,size:content.length,uid:0,gid:0,atime:1,mtime:1});
              const stat=(id,name)=>remoteFiles.has(name)?s.attrs(id,attrs(remoteFiles.get(name))):s.status(id,2);
              s.on('REALPATH',id=>s.name(id,[{filename:'/',longname:'/',attrs:{mode:0o40755,size:0,uid:0,gid:0,atime:1,mtime:1}}]));
              s.on('OPENDIR',id=>s.handle(id,Buffer.from('d')));
              s.on('READDIR',id=>{if(read)return s.status(id,1);read=true;s.name(id,[{filename:'marker.txt',longname:'marker.txt',attrs:attrs(remoteFiles.get('/marker.txt'))}]);});
              s.on('LSTAT',stat);s.on('STAT',stat);
              s.on('OPEN',(id,name,flags)=>{if(!(flags&8)&&!remoteFiles.has(name))return s.status(id,2);if(flags&16)remoteFiles.set(name,Buffer.alloc(0));const key=String(++serial);handles.set(key,name);s.handle(id,Buffer.from(key));});
              s.on('FSTAT',(id,handle)=>s.attrs(id,attrs(remoteFiles.get(handles.get(handle.toString())))));
              s.on('READ',(id,handle,offset,length)=>{const content=remoteFiles.get(handles.get(handle.toString()));if(offset>=content.length)return s.status(id,1);s.data(id,content.subarray(offset,offset+length));});
              s.on('WRITE',(id,handle,offset,data)=>{const name=handles.get(handle.toString()),old=remoteFiles.get(name),next=Buffer.alloc(Math.max(old.length,offset+data.length));old.copy(next);data.copy(next,offset);remoteFiles.set(name,next);s.status(id,0);});
              s.on('CLOSE',(id,handle)=>{handles.delete(handle.toString());s.status(id,0);});
            });
          }));});
        await new Promise(resolve=>sshServer.listen(0,'127.0.0.1',resolve));
        const port=sshServer.address().port;
        const echoed=await window.webContents.executeJavaScript(`(async()=>{
          let id, stop; const timeout=setTimeout(()=>stop?.(),8000);
          try { return await new Promise(async(resolve,reject)=>{
            stop=window.rdpManager.ssh.onEvent(event=>{if(event.id!==id)return; if(event.type==='ready') window.rdpManager.ssh.write(id,'s09-ssh-marker').catch(reject); else if(event.type==='data') resolve(new TextDecoder().decode(event.bytes)); else if(event.type==='error') reject(new Error(event.message));});
            try {id=(await window.rdpManager.ssh.open({host:'127.0.0.1',port:${port},username:'ci-user',password:'ci-password',mode:'ssh'})).id;}catch(e){reject(e);}
            setTimeout(()=>reject(new Error('SSH IPC timeout')),7500);
          }); } finally {clearTimeout(timeout);stop?.(); if(id) await window.rdpManager.ssh.close(id);}
        })()`);
        assert.equal(echoed,'s09-ssh-marker');
        const listing=await window.webContents.executeJavaScript(`(async()=>{
          let id,stop,timer;
          try { return await new Promise(async(resolve,reject)=>{
            timer=setTimeout(()=>reject(new Error('SFTP IPC timeout')),25000);
            stop=window.rdpManager.ssh.onEvent(event=>{if(event.id!==id)return; if(event.type==='ready') (async()=>{const list=await window.rdpManager.ssh.list(id,'/');await window.rdpManager.ssh.transferBetween(id,${JSON.stringify(directory)},'/', 'upload.txt','upload');await window.rdpManager.ssh.transferBetween(id,${JSON.stringify(directory)},'/', 'marker.txt','download');return list;})().then(resolve,reject); else if(event.type==='error') reject(new Error(event.message));});
            try {id=(await window.rdpManager.ssh.open({host:'127.0.0.1',port:${port},username:'ci-user',password:'ci-password',mode:'sftp'})).id;}catch(e){reject(e);}
          }); } finally {clearTimeout(timer);stop?.();if(id) await window.rdpManager.ssh.close(id);}
        })()`);
        assert.equal(listing.path,'/');assert.equal(listing.files.length,1);assert.equal(listing.files[0].name,'marker.txt');assert.equal(listing.files[0].file,true);
        assert.equal(remoteFiles.get('/upload.txt').toString(),'local marker');assert.equal(fs.readFileSync(path.join(directory,'marker.txt'),'utf8'),'remote marker');
        sshServer.close();sshServer=null;
      }
      foreign=new BrowserWindow({show:false,webPreferences:{preload:path.resolve(__dirname,'../../preload.js'),sandbox:true,contextIsolation:true,nodeIntegration:false}});
      await foreign.loadFile(foreignFile);
      const denied=await foreign.webContents.executeJavaScript(`(async()=>{try {await window.rdpManager.readClipboard();return false;}catch{return true;}})()`);
      assert.equal(denied,true,'foreign window reached the real clipboard handler');
      console.log(`Real main.js IPC smoke passed: ${manager?'server manager':'client'}`);cleanup(0);
    } catch(error){console.error('Real main.js IPC smoke failed:',error);cleanup(1);}
  });
});
require('../../main');
