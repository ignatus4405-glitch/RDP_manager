'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),{EventEmitter}=require('node:events'),{pathToFileURL}=require('node:url');

async function harness(manager=false) {
  const handlers=new Map(), events=new Map(), windows=[];
  class Window extends EventEmitter {
    constructor(options){super();this.options=options;this.webContents=new EventEmitter();this.webContents.mainFrame={url:''};this.webContents.setWindowOpenHandler=()=>{};this.webContents.send=()=>{};windows.push(this);}
    loadFile(file){this.webContents.mainFrame.url=pathToFileURL(file).href;}
    isDestroyed(){return false;}
  }
  const app=new EventEmitter();Object.assign(app,{getPath:()=>'/tmp',getVersion:()=> '1.0.0',isPackaged:false,requestSingleInstanceLock:()=>true,whenReady:()=>Promise.resolve(),quit:()=>{}});
  const electron={app,BrowserWindow:Window,ipcMain:{handle:(name,fn)=>handlers.set(name,fn),on:(name,fn)=>events.set(name,fn)},shell:{},dialog:{},clipboard:{readText:()=> 'clipboard-test'},safeStorage:{},nativeImage:{},Notification:{},Menu:{}};
  const generic=()=>({});
  const stubs={
    './web-app-view':{createWebAppView:generic}, './local-credentials':{createLocalCredentials:generic},
    './rdp-file-writer':{createRdpFileWriter:generic}, './clipboard-file-source':{createClipboardFileSource:generic},
    './rdp-clipboard-receiver':{createClipboardReceiver:generic}, './clipboard-rich':{createRichClipboard:generic},
    './windows-virtual-clipboard':{createWindowsVirtualClipboard:generic}, './windows-layout-hook':{createWindowsLayoutHook:generic},
    './ssh-session':{createSshSession:generic}, './update-controller':{createUpdateController:()=>({check:()=>{},getState:()=>({phase:'idle'})})},
    'electron-updater':{}, electron,
  };
  const filename=path.join(__dirname,'../main.js');
  const load=name=>Object.hasOwn(stubs,name)?stubs[name]:name.startsWith('./')?require(path.join(path.dirname(filename),name)):require(name);
  const fakeProcess={argv:manager?['electron','main','--server-manager']:['electron','main'],platform:'linux',env:{},resourcesPath:'/tmp'};
  vm.runInNewContext(fs.readFileSync(filename,'utf8'),{require:load,__dirname:path.dirname(filename),process:fakeProcess,console,Buffer,URL,AbortSignal,setInterval:()=>0,clearInterval:()=>{},setImmediate});
  await new Promise(resolve=>setImmediate(resolve));
  return {handlers,events,window:windows[0]};
}

test('all registered invoke handlers reject foreign sender and subframe before their side effects',async()=>{
  for(const manager of [false,true]) {
    const {handlers,events,window}=await harness(manager);
    const foreign={sender:{},senderFrame:{url:'https://example.invalid/'}};
    const subframe={sender:window.webContents,senderFrame:{url:window.webContents.mainFrame.url}};
    for(const [name,handler] of handlers) {
      for(const event of [foreign,subframe]) {
        await assert.rejects(async()=>handler(event),/Недопустимый отправитель IPC/,`${name} allowed untrusted ${manager?'manager':'client'} event`);
      }
    }
    assert.doesNotThrow(()=>events.get('rdp-layout-focus')(foreign,true,1));
    const valid={sender:window.webContents,senderFrame:window.webContents.mainFrame};
    assert.equal(await handlers.get('app-version')(valid),'1.0.0');
    assert.equal((await handlers.get('update-state')(valid)).phase,'idle');
    if(!manager) assert.equal(await handlers.get('clipboard-read')(valid),'clipboard-test');
    else await assert.rejects(async()=>handlers.get('clipboard-read')(valid),/Недопустимый отправитель IPC/);
    window.webContents.mainFrame.url='https://example.invalid/';
    await assert.rejects(async()=>handlers.get('app-version')(valid),/Недопустимый отправитель IPC/);
  }
});
