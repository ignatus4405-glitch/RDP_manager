'use strict';
// Disposable Windows CI: real WebContentsView, guarded Windows file dialog,
// lock coordinator and isolated lock window. Server auth and OS lock are
// simulated; this does not test the packaged app or a physical OS lock.
const {app,BrowserWindow,ipcMain}=require('electron');
const {EventEmitter}=require('node:events');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),https=require('node:https'),assert=require('node:assert/strict');
const {spawn,execFile}=require('node:child_process'),{promisify}=require('node:util');
const {createWebAppView}=require('../../web-app-view');
const {createWebFileChooserPrototype}=require('../../web-file-chooser-prototype');
const {createIsolatedDialog}=require('../../isolated-dialog');
const {createNativeDialogGuard}=require('../../native-dialog-guard');
const {createLockCoordinator}=require('../../lock-coordinator');
const {createLockRecoveryGuard}=require('../../lock-recovery-guard');
const {registerLockIpc}=require('../../lock-ipc');
const probe=path.join(__dirname,'windows-dialog-visible.ps1'),execute=promisify(execFile);
const timeout=setTimeout(()=>{console.error('Integrated web lock smoke timed out');app.exit(1);},120000);
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function waitFor(fn,label,ms=20000){const end=Date.now()+ms;while(Date.now()<end){const value=await fn();if(value)return value;await delay(50);}throw Error('Timed out: '+label);}
let main,server,view,webApp,child,controller;
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rdpm-web-lock-'));
async function run(){
 assert.equal(process.platform,'win32');await app.whenReady();
 const fixtures=path.join(__dirname,'../../../server/test/fixtures');
 server=https.createServer({cert:fs.readFileSync(path.join(fixtures,'rdp-test-cert.pem')),key:fs.readFileSync(path.join(fixtures,'rdp-test-key.pem'))},(_req,res)=>{res.setHeader('content-type','text/html');res.end('<input id="pick" type="file"><form><input name="user" type="text"><input name="pass" type="password"></form><p>test</p>');});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 main=new BrowserWindow({width:640,height:480,show:true,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});
 await main.loadURL('data:text/html,<html><body>manager fixture</body></html>');
 const nativeGuard=createNativeDialogGuard(createIsolatedDialog({spawnProcess:(exe,args,options)=>{child=spawn(exe,args,options);return child;}}));
 const fixtureFile=path.join(dir,'fixture-upload.txt');fs.writeFileSync(fixtureFile,'fixture data');
 let fixtureSelection=false,simulatedBusy=false,delayResponse=false,commandSent=false,actualReply=false,commandFailure=null,releaseResponse;
 let delayFill=false,fillSent=false,fillReply=false,fillFailure=null,releaseFill;
 const fillGate=new Promise(resolve=>{releaseFill=resolve;});
 const responseGate=new Promise(resolve=>{releaseResponse=resolve;});
 const dialogs={showMessageBox:(parent,options)=>['Сообщение веб-сайта','Покинуть страницу?'].includes(options.title)?nativeGuard.showMessageBox(parent,options):Promise.resolve({response:1}),showOpenDialog:(...args)=>fixtureSelection?Promise.resolve({canceled:false,filePaths:[fixtureFile]}):nativeGuard.showOpenDialog(...args),showPrompt:(...args)=>nativeGuard.showPrompt(...args)};
 webApp=createWebAppView(()=>main,undefined,dialogs,{createChooser:options=>{
  // Forward to the real Electron debugger. Only the JS promise response to
  // the real fixture DOM command is held, after it has reached Chromium.
  const wc=options.contents,debug=wc.debugger;
  const executeFill=wc.executeJavaScriptInIsolatedWorld.bind(wc);
  wc.executeJavaScriptInIsolatedWorld=(...args)=>{
   const actual=executeFill(...args);
   if(!delayFill)return actual;
   fillSent=true;
   return actual.then(async result=>{fillReply=true;await fillGate;return result;},async error=>{fillFailure=error;await fillGate;throw error;});
  };
  const wrapped={on:debug.on.bind(debug),removeListener:debug.removeListener.bind(debug),attach:debug.attach.bind(debug),detach:debug.detach.bind(debug),isAttached:debug.isAttached.bind(debug),
   sendCommand(...args){
    const actual=debug.sendCommand(...args);
    if(!delayResponse || args[0]!=='DOM.setFileInputFiles') return actual;
    commandSent=true;
    return actual.then(async result=>{actualReply=true;await responseGate;return result;},async error=>{commandFailure=error;await responseGate;throw error;});
   }};
  const contents={debugger:wrapped,on:wc.on.bind(wc),removeListener:wc.removeListener.bind(wc)};
  const guard=createWebFileChooserPrototype({...options,contents});return {...guard,isPending:()=>simulatedBusy || guard.isPending()};
 }});
 const sid='a'.repeat(43),user={id:1,username:'fixture',disabled:false,must_change_password:false};
 const ok=data=>({ok:true,status:200,json:async()=>data});
 const fetch=async(url,options={})=>{
  if(url.endsWith('/api/me'))return ok({user,session_id:sid});
  if(url.endsWith('/lock-settings'))return ok({idle_minutes:15});
  if(url.endsWith('/reauth'))return JSON.parse(options.body).password==='correct'?ok({user,session_id:sid,token:'renewed'}):{ok:false,status:401};
  throw Error('Unexpected route');
 };
 const monitor=new EventEmitter();monitor.getSystemIdleTime=()=>0;
 const errors=[];
 const recoveryGuard=createLockRecoveryGuard({directory:dir,mayRelease:()=>true});assert.equal(recoveryGuard.arm().armed,true);
 controller=createLockCoordinator({fetch,powerMonitor:monitor,BrowserWindow,getMainWindow:()=>main,webAppView:webApp,dialogGuard:nativeGuard,recoveryGuard,installToken:async()=>true,exitSession:async()=>false,onError:error=>errors.push(error.message)});
 registerLockIpc({ipcMain,getCoordinator:()=>controller,requireClientWindow:()=>{throw Error('not used');}});
 assert.equal(await controller.start('https://fixture.invalid','fixture-token'),true);
 webApp.open({url:`https://127.0.0.1:${server.address().port}/`,username:'',password:'',bounds:{x:0,y:0,width:400,height:300}});
 view=main.contentView.children.find(entry=>entry.webContents);assert.ok(view);
 await waitFor(async()=>{try{return await view.webContents.executeJavaScript("!!document.getElementById('pick')");}catch{return false;}},'web page loaded',30000);
 void view.webContents.executeJavaScript("document.getElementById('pick').click()",true).catch(()=>{});
 await waitFor(()=>child?.pid,'native chooser process');
 const title='Выберите файлы для веб-сайта';
 await waitFor(async()=>{try{await execute('powershell.exe',['-NoProfile','-NonInteractive','-File',probe,'-ProcessId',String(child.pid),'-Title',title],{timeout:5000,windowsHide:true});return true;}catch{return false;}},'native chooser visible');
 monitor.emit('lock-screen');assert.equal(main.isVisible(),false);assert.equal(view.getVisible(),false);
 await waitFor(()=>child.exitCode!==null||child.signalCode!==null,'native chooser exited');
 const lock=await waitFor(()=>BrowserWindow.getAllWindows().find(w=>w!==main&&!w.isDestroyed()),'lock window');
 await waitFor(()=>!lock.webContents.isLoadingMainFrame() && lock.webContents.getURL().startsWith('file:'),'lock document');
 assert.deepEqual(await lock.webContents.executeJavaScript("window.lockWindow.verify('wrong')"),{ok:false,code:'invalid'});
 assert.equal(view.webContents.isDestroyed(),false);
 // Simulate a delayed DevTools response after the real chooser has closed.
 simulatedBusy=true;assert.deepEqual(await lock.webContents.executeJavaScript("window.lockWindow.verify('correct')"),{ok:false,code:'offline'});
 assert.equal(main.isVisible(),false);simulatedBusy=false;
 void lock.webContents.executeJavaScript("window.lockWindow.verify('correct')").catch(()=>{});
 await waitFor(()=>!controller.isLocked() && main.isVisible(),'unlock');
 assert.equal(view.getVisible(),true);assert.equal(view.webContents.isDestroyed(),false);
 assert.equal(await view.webContents.executeJavaScript("document.getElementById('pick').files.length"),0);
 // The page's real confirm is routed to the isolated message-box backend.
 // Hold it open, trigger another simulated lock and require rejection.
 child=null;const response=view.webContents.executeJavaScript("window.confirm('fixture confirmation')",true);
 await waitFor(()=>child?.pid,'web confirm process');
 const confirmTitle='Сообщение веб-сайта';
 await waitFor(async()=>{try{await execute('powershell.exe',['-NoProfile','-NonInteractive','-File',probe,'-ProcessId',String(child.pid),'-Title',confirmTitle],{timeout:5000,windowsHide:true});return true;}catch{return false;}},'web confirm visible');
 monitor.emit('lock-screen');assert.equal(main.isVisible(),false);assert.equal(view.getVisible(),false);
 await waitFor(()=>child.exitCode!==null||child.signalCode!==null,'web confirm closed');
 assert.equal(await response,false);
 const second=await waitFor(()=>BrowserWindow.getAllWindows().find(w=>w!==main&&!w.isDestroyed()),'second lock window');
 await waitFor(()=>!second.webContents.isLoadingMainFrame() && second.webContents.getURL().startsWith('file:'),'second lock document');
 void second.webContents.executeJavaScript("window.lockWindow.verify('correct')").catch(()=>{});
 await waitFor(()=>!controller.isLocked() && main.isVisible(),'second unlock');
 assert.equal(view.webContents.isDestroyed(),false);assert.deepEqual(errors,[]);
 // Electron's page-level prompt support is not assumed: detect and record
 // whether Chromium actually dispatches it rather than claiming the mock test
 // proves browser support. This fixture expects the current unsupported API.
 const unsupported=await view.webContents.executeJavaScript("(()=>{try{window.prompt('fixture input','fixture value');return false;}catch(e){return e instanceof Error;}})()",true);
 assert.equal(unsupported,true,'Electron prompt behavior changed; update this fixture');
 // A real onbeforeunload question remains cancellable when the manager locks.
 await view.webContents.executeJavaScript("window.onbeforeunload=e=>{e.preventDefault();e.returnValue='';return '';};true",true);
 child=null;view.webContents.reload();
 await waitFor(()=>child?.pid,'beforeunload process');const leavingTitle='Покинуть страницу?';
 await waitFor(async()=>{try{await execute('powershell.exe',['-NoProfile','-NonInteractive','-File',probe,'-ProcessId',String(child.pid),'-Title',leavingTitle],{timeout:5000,windowsHide:true});return true;}catch{return false;}},'beforeunload visible');
 monitor.emit('lock-screen');await waitFor(()=>child.exitCode!==null||child.signalCode!==null,'beforeunload closed');
 const third=await waitFor(()=>BrowserWindow.getAllWindows().find(w=>w!==main&&!w.isDestroyed()),'third lock window');
 await waitFor(()=>!third.webContents.isLoadingMainFrame() && third.webContents.getURL().startsWith('file:'),'third lock document');
 void third.webContents.executeJavaScript("window.lockWindow.verify('correct')").catch(()=>{});
 await waitFor(()=>!controller.isLocked() && main.isVisible(),'third unlock');
 assert.equal(view.webContents.isDestroyed(),false);assert.deepEqual(errors,[]);
 // Select a disposable fixture via a stubbed picker, dispatch the real CDP
 // DOM command, and hold only its returned promise after Chromium responds.
 await view.webContents.executeJavaScript("window.onbeforeunload=null");
 fixtureSelection=true;delayResponse=true;
 void view.webContents.executeJavaScript("document.getElementById('pick').click()",true).catch(()=>{});
 await waitFor(()=>commandSent,'actual DOM command sent');
 await waitFor(()=>actualReply || commandFailure,'actual DOM response');
 if(commandFailure) throw commandFailure;
 assert.equal(await view.webContents.executeJavaScript("document.getElementById('pick').files[0].text()"),'fixture data');
 assert.equal(webApp.hasPendingInteractions(),true);webApp.close();assert.equal(webApp.hasPendingInteractions(),true);
 monitor.emit('lock-screen');
 const fourth=await waitFor(()=>BrowserWindow.getAllWindows().find(w=>w!==main&&!w.isDestroyed()),'fourth lock window');
 await waitFor(()=>!fourth.webContents.isLoadingMainFrame() && fourth.webContents.getURL().startsWith('file:'),'fourth lock document');
 assert.deepEqual(await fourth.webContents.executeJavaScript("window.lockWindow.verify('correct')"),{ok:false,code:'offline'});
 assert.equal(main.isVisible(),false);releaseResponse();
 await waitFor(()=>!webApp.hasPendingInteractions(),'real command promise settled');
 void fourth.webContents.executeJavaScript("window.lockWindow.verify('correct')").catch(()=>{});
 await waitFor(()=>!controller.isLocked() && main.isVisible(),'fourth unlock');
 assert.equal(webApp.hasPendingInteractions(),false);assert.deepEqual(errors,[]);
 // Real isolated-world autofill executes against the fixture form; hold only
 // the returned promise to model an in-flight reply at the lock boundary.
 delayFill=true;webApp.open({url:`https://127.0.0.1:${server.address().port}/`,username:'fixture-user',password:'fixture-password',bounds:{x:0,y:0,width:400,height:300}});
 const fillView=main.contentView.children.find(entry=>entry.webContents);assert.ok(fillView);
 await waitFor(()=>fillSent && (fillReply || fillFailure),'real autofill response',30000);if(fillFailure)throw fillFailure;
 assert.equal(await fillView.webContents.executeJavaScript("document.querySelector('input[name=user]').value==='fixture-user' && document.querySelector('input[name=pass]').value==='fixture-password'"),true);
 assert.equal(webApp.hasPendingInteractions(),true);webApp.close();assert.equal(webApp.hasPendingInteractions(),true);
 monitor.emit('lock-screen');
 const fifth=await waitFor(()=>BrowserWindow.getAllWindows().find(w=>w!==main&&!w.isDestroyed()),'fifth lock window');
 await waitFor(()=>!fifth.webContents.isLoadingMainFrame() && fifth.webContents.getURL().startsWith('file:'),'fifth lock document');
 assert.deepEqual(await fifth.webContents.executeJavaScript("window.lockWindow.verify('correct')"),{ok:false,code:'offline'});
 assert.equal(main.isVisible(),false);releaseFill();await waitFor(()=>!webApp.hasPendingInteractions(),'autofill promise settled');
 void fifth.webContents.executeJavaScript("window.lockWindow.verify('correct')").catch(()=>{});
 await waitFor(()=>!controller.isLocked() && main.isVisible(),'fifth unlock');assert.deepEqual(errors,[]);controller.stop();
 console.log('Real DOM chooser and isolated autofill with delayed responses retain closed-view barriers across simulated locks');
}
async function finish(code){clearTimeout(timeout);try{child?.kill();}catch{}try{controller?.stop();}catch{}try{webApp?.close();}catch{}try{server?.close();}catch{}try{fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200});}catch{}for(const win of BrowserWindow.getAllWindows())try{win.destroy();}catch{}app.exit(code);}
run().then(()=>finish(0),error=>{console.error(error);void finish(1);});
