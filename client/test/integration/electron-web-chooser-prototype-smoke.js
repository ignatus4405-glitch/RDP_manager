'use strict';
// Disposable Windows CI: real Chromium file input, DevTools interception and
// actual file bytes in a WebContentsView and an out-of-process iframe. A real
// native chooser is cancelled by a simulated lock; no installed app is tested.
const {app,BrowserWindow,WebContentsView}=require('electron');
app.commandLine.appendSwitch('site-per-process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const {createWebFileChooserPrototype}=require('../../web-file-chooser-prototype');
const {createIsolatedDialog}=require('../../isolated-dialog');
const {createNativeDialogGuard}=require('../../native-dialog-guard');
const {spawn,execFile}=require('node:child_process'),{promisify}=require('node:util');
const execute=promisify(execFile),dialogProbe=path.join(__dirname,'windows-dialog-visible.ps1');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rdpm-web-chooser-'));
let stage='startup', events=[];
const timeout=setTimeout(()=>{console.error('Web chooser prototype smoke timed out at '+stage+'; CDP events='+events.join(','));app.exit(1);},90000);
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function waitFor(fn,label){const until=Date.now()+15000;while(Date.now()<until){if(await fn())return;await delay(50);}throw Error('Timed out: '+label);}
let win,view,guard,server,dialogChild;
async function run(){
 assert.equal(process.platform,'win32');await app.whenReady();
 const filename=path.join(dir,'example.txt');fs.writeFileSync(filename,'fixture bytes');
 win=new BrowserWindow({show:true,width:640,height:480});
 view=new WebContentsView({webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});
 win.contentView.addChildView(view);view.setBounds({x:0,y:0,width:640,height:480});
 let locked=false,blocked=false,finish,requests=0,unsupported=[];const errors=[];
 const dialogs={showOpenDialog:async()=>{requests++;if(blocked)return new Promise(resolve=>{finish=resolve;});return {canceled:false,filePaths:[filename]};}};
 view.webContents.debugger.on('message',(_event,method,params,session)=>{if(method==='Page.fileChooserOpened')events.push(method+':'+(session||'root'));if(method==='Target.attachedToTarget')events.push('attached:'+(params?.targetInfo?.type||'?'));});
 guard=createWebFileChooserPrototype({contents:view.webContents,window:win,dialogs,isLocked:()=>locked,onUnsupported:reason=>unsupported.push(reason),onFailure:error=>{errors.push(error.message);events.push('error:'+error.message);}});
 // Chromium needs a live renderer before Page.enable; blank is trusted and
 // no untrusted site is loaded until interception is ready.
 stage='bootstrap blank';await view.webContents.loadURL('about:blank');
 stage='start debugger';await guard.start();
 stage='load page';await view.webContents.loadURL('data:text/html,<input id="f" type="file"><p>Chooser fixture</p>');
 stage='first click';void view.webContents.executeJavaScript("document.getElementById('f').click()",true).catch(error=>events.push('click-error:'+error.message));
 stage='first selection';await waitFor(()=>view.webContents.executeJavaScript("document.getElementById('f').files.length===1"),'file selected');
 assert.equal(await view.webContents.executeJavaScript("document.getElementById('f').files[0].text()"),'fixture bytes');
 await view.webContents.executeJavaScript("document.getElementById('f').value=''",true);
 blocked=true;stage='second click';void view.webContents.executeJavaScript("document.getElementById('f').click()",true).catch(error=>events.push('click-error:'+error.message));
 stage='pending selection';await waitFor(()=>!!finish,'pending selection');locked=true;guard.invalidate();finish({canceled:false,filePaths:[filename]});
 await waitFor(()=>!guard.isPending(),'cancelled selection');
 assert.equal(await view.webContents.executeJavaScript("document.getElementById('f').files.length"),0);
 assert.equal(requests,2);assert.deepEqual(errors,[]);
 // Serve a cross-site child on a second loopback IP. Chromium is forced to put
 // it in another renderer, so root-target-only interception is insufficient.
 locked=false;blocked=false;finish=null;
 server=http.createServer((req,res)=>{res.setHeader('content-type','text/html');if(req.url==='/child')res.end('<input id="child" type="file"><input id="folder" type="file" webkitdirectory>');else res.end(`<iframe src="http://127.0.0.2:${server.address().port}/child"></iframe>`);});
 await new Promise(resolve=>server.listen(0,'0.0.0.0',resolve));
 stage='cross-site load';await view.webContents.loadURL(`http://127.0.0.1:${server.address().port}/`);
 let frame;await waitFor(()=>{frame=view.webContents.mainFrame.frames.find(f=>f.url.includes('/child'));return !!frame;},'cross-site frame');
 assert.notEqual(frame.processId,view.webContents.mainFrame.processId,'fixture must be a different renderer');
 stage='cross-site selection';void frame.executeJavaScript("document.getElementById('child').click()",true).catch(error=>events.push('frame-click-error:'+error.message));
 await waitFor(()=>frame.executeJavaScript("document.getElementById('child').files.length===1"),'cross-site selection');
 assert.equal(await frame.executeJavaScript("document.getElementById('child').files[0].text()"),'fixture bytes');
 assert.equal(requests,3);assert.deepEqual(errors,[]);
 stage='unsupported folder selection';void frame.executeJavaScript("document.getElementById('folder').click()",true).catch(error=>events.push('folder-click-error:'+error.message));
 await waitFor(()=>unsupported.includes('directory'),'folder rejection');
 assert.equal(requests,3,'directory input must not open an ordinary file picker');
 // Exercise a visible, isolated Windows chooser triggered from the separate
 // renderer, then cancel it as the lock controller would. No path is chosen.
 await frame.executeJavaScript("document.getElementById('child').value=''");
 const isolated=createIsolatedDialog({spawnProcess:(exe,args,options)=>{dialogChild=spawn(exe,args,options);return dialogChild;}});
 const nativeGuard=createNativeDialogGuard(isolated);
 dialogs.showOpenDialog=(parent,options)=>nativeGuard.showOpenDialog(parent,options);
 stage='cross-site native picker';void frame.executeJavaScript("document.getElementById('child').click()",true).catch(error=>events.push('native-frame-click-error:'+error.message));
 await waitFor(()=>!!dialogChild?.pid,'native dialog process');
 const title='Выберите файлы для веб-сайта';
 await waitFor(async()=>{try{await execute('powershell.exe',['-NoProfile','-NonInteractive','-File',dialogProbe,'-ProcessId',String(dialogChild.pid),'-Title',title],{timeout:5000,windowsHide:true});return true;}catch{return false;}},'visible native web picker');
 assert.equal(win.isEnabled(),false);locked=true;guard.invalidate();nativeGuard.lock();win.hide();
 await waitFor(()=>dialogChild.exitCode!==null || dialogChild.signalCode!==null,'native picker terminated');
 await waitFor(()=>!guard.isPending() && nativeGuard.activeCount()===0,'native picker cancelled');
 assert.equal(win.isVisible(),false);assert.equal(await frame.executeJavaScript("document.getElementById('child').files.length"),0);
 try{await execute('powershell.exe',['-NoProfile','-NonInteractive','-File',dialogProbe,'-ProcessId',String(dialogChild.pid),'-Title',title],{timeout:5000,windowsHide:true});assert.fail('Native picker remained visible');}catch(error){if(error.code==='ERR_ASSERTION')throw error;}
 assert.deepEqual(errors,[]);
 console.log('Prototype: cross-process web file chooser visible and cancelled on simulated lock');
}
async function finish(code){clearTimeout(timeout);try{dialogChild?.kill();}catch{}try{guard?.close();}catch{}try{server?.close();}catch{}try{if(view&&!view.webContents.isDestroyed())view.webContents.close();}catch{}try{win?.destroy();}catch{}try{fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200});}catch{}app.exit(code);}
run().then(()=>finish(0),error=>{console.error(error);console.error('Stage='+stage+'; CDP events='+events.join(','));void finish(1);});
