'use strict';
// Experimental test-only Chromium DevTools file-chooser interception.
// Connected only in the unpackaged Windows test mode, never in production.
// Browser/DevTools detach and in-flight DOM commands require further
// investigation before this can serve as a lock boundary.
function createWebFileChooserPrototype({contents, window, dialogs, isLocked, allowDirectories = false, onFailure = () => {}, onUnsupported = () => {}}) {
  if (!contents?.debugger || !window || typeof dialogs?.showOpenDialog !== 'function' || typeof isLocked !== 'function') throw new TypeError('Invalid chooser dependencies');
  const debug = contents.debugger;
  let enabled = false, closed = false, pending = false, pendingJs = 0, revision = 0;
  const fail = error => { try { onFailure(error); } catch {} };
  function invalidate() { revision++; }
  async function choose(params, sessionId) {
    if (!enabled || closed || pending || isLocked() || !Number.isSafeInteger(params?.backendNodeId) || params.backendNodeId <= 0 || !['selectSingle','selectMultiple'].includes(params.mode)) return;
    pending = true;
    const current = revision;
    try {
      // CDP's mode does not reliably distinguish a folder picker. Inspect the
      // input itself; never silently replace directory upload with a file.
      const query={backendNodeId:params.backendNodeId};
      async function inspect() {
        const described = sessionId ? await debug.sendCommand('DOM.describeNode',query,sessionId) : await debug.sendCommand('DOM.describeNode',query);
        const node=described?.node, attrs=node?.attributes;
        if (node?.nodeName?.toLowerCase() !== 'input' || !Array.isArray(attrs) || attrs.length % 2 !== 0 || attrs.some(a=>typeof a!=='string')) throw new Error('Unsupported chooser node');
        const attributes=new Map();for(let i=0;i<attrs.length;i+=2)attributes.set(attrs[i].toLowerCase(),attrs[i+1]);
        if (attributes.get('type')?.toLowerCase() !== 'file') throw new Error('Unsupported chooser node');
        return {directory:attributes.has('webkitdirectory') || attributes.has('directory'),multiple:attributes.has('multiple'),accept:attributes.get('accept') || ''};
      }
      const initial=await inspect();
      if (closed || !enabled || isLocked() || current !== revision) return;
      if (initial.directory && allowDirectories !== true) { try { onUnsupported('directory'); } catch {} return; }
      const properties=initial.directory ? ['openDirectory'] : params.mode === 'selectMultiple' ? ['openFile','multiSelections'] : ['openFile'];
      const result = await dialogs.showOpenDialog(window, {title:'Выберите файлы для веб-сайта',properties});
      if (closed || !enabled || isLocked() || current !== revision || result?.canceled || !Array.isArray(result?.filePaths) || !result.filePaths.length || result.filePaths.some(p=>typeof p!=='string' || !p)) return;
      if ((initial.directory || params.mode === 'selectSingle') && result.filePaths.length !== 1) return;
      const latest=await inspect();
      if (closed || !enabled || isLocked() || current !== revision || latest.directory !== initial.directory || latest.multiple !== initial.multiple || latest.accept !== initial.accept) return;
      const command={files:result.filePaths,backendNodeId:params.backendNodeId};
      if (sessionId) await debug.sendCommand('DOM.setFileInputFiles',command,sessionId);
      else await debug.sendCommand('DOM.setFileInputFiles',command);
    } catch (error) { if (!closed && !isLocked() && current === revision) fail(error); }
    finally { pending = false; }
  }
  // Auto-attached out-of-process frames remain paused until their own target
  // has interception installed. Errors leave the target paused, not unguarded.
  async function attachTarget(params) {
    const id=params?.sessionId;
    if (typeof id !== 'string' || !id || closed) return;
    try {
      if (params.targetInfo?.type === 'iframe') {
        await debug.sendCommand('Page.enable',{},id);
        await debug.sendCommand('Page.setInterceptFileChooserDialog',{enabled:true},id);
        await debug.sendCommand('Target.setAutoAttach',{autoAttach:true,waitForDebuggerOnStart:true,flatten:true},id);
      }
      if (!closed) await debug.sendCommand('Runtime.runIfWaitingForDebugger',{},id);
    } catch (error) { if (!closed) fail(error); }
  }
  // Experimental JS dialog bridge. Unsupported dialogs are cancelled rather
  // than silently authorizing navigation or input.
  async function javascriptDialog(params,sessionId) {
    if (closed) return;
    pendingJs++;
    const current=revision;let accept=false,promptText;
    try {
      if (enabled && !isLocked() && params?.type === 'prompt' && typeof dialogs.showPrompt === 'function') {
        const defaultValue=typeof params.defaultPrompt==='string'?params.defaultPrompt:'';
        if (defaultValue.length>4096) { try { onUnsupported('prompt-too-long'); } catch {} }
        else {
          const response=await dialogs.showPrompt(window,{title:'Ввод на веб-сайте',message:String(params.message || '').slice(0,4096),defaultValue});
          if (!closed && enabled && !isLocked() && current===revision && response?.canceled===false && typeof response.value==='string' && response.value.length<=4096) {accept=true;promptText=response.value;}
        }
      } else if (enabled && !isLocked() && ['alert','confirm','beforeunload'].includes(params?.type) && typeof dialogs.showMessageBox === 'function') {
        const isAlert=params.type==='alert',leaving=params.type==='beforeunload';
        const response=await dialogs.showMessageBox(window,{type:'question',title:leaving?'Покинуть страницу?':'Сообщение веб-сайта',message:String(params.message || '').slice(0,4096) || (leaving?'Изменения на странице могут быть не сохранены.':'Сообщение веб-сайта'),buttons:isAlert?['OK']:leaving?['Остаться','Покинуть']:['Отмена','OK'],defaultId:0,cancelId:0,noLink:true});
        accept=!closed && enabled && !isLocked() && current===revision && response?.response===(isAlert?0:1);
      } else if (params?.type==='prompt' || params?.type==='beforeunload') { try { onUnsupported(params.type); } catch {} }
    } catch (error) { if (!closed && !isLocked() && current===revision) fail(error); }
    try {
      if (!closed && debug.isAttached()) {
        const command=promptText===undefined?{accept}:{accept,promptText};
        if (sessionId) await debug.sendCommand('Page.handleJavaScriptDialog',command,sessionId);
        else await debug.sendCommand('Page.handleJavaScriptDialog',command);
      }
    } catch (error) { if (!closed && !isLocked() && current===revision) fail(error); }
    finally { pendingJs--; }
  }
  function message(_event,method,params,sessionId) {
    if (method === 'Page.fileChooserOpened') void choose(params,sessionId);
    else if (method === 'Page.javascriptDialogOpening') void javascriptDialog(params,sessionId);
    else if (method === 'Target.attachedToTarget') void attachTarget(params);
    else if (method === 'Target.detachedFromTarget') invalidate();
  }
  function detached() { if (closed) return; enabled = false; invalidate(); fail(new Error('Web chooser debugger detached')); }
  function navigation(_event,_url,isInPlace) { if (!isInPlace) invalidate(); }
  async function start() {
    if (closed || enabled) throw new Error('Chooser already started or closed');
    debug.on('message',message);debug.on('detach',detached);contents.on('did-start-navigation',navigation);
    try {
      debug.attach('1.3');
      await debug.sendCommand('Page.enable');
      await debug.sendCommand('Page.setInterceptFileChooserDialog',{enabled:true});
      if (closed || !debug.isAttached()) throw new Error('Chooser debugger unavailable');
      enabled=true;
      await debug.sendCommand('Target.setAutoAttach',{autoAttach:true,waitForDebuggerOnStart:true,flatten:true});
      if (closed || !debug.isAttached()) throw new Error('Chooser debugger unavailable');
    } catch (error) { close(); throw error; }
  }
  function close() {
    if (closed) return;
    closed=true;enabled=false;invalidate();
    debug.removeListener('message',message);debug.removeListener('detach',detached);contents.removeListener('did-start-navigation',navigation);
    // Propagate teardown failure: callers must keep the lock barrier closed
    // when it is unknown whether interception was removed successfully.
    if (debug.isAttached()) debug.detach();
  }
  return {start,close,invalidate,isPending:()=>pending || pendingJs > 0};
}
module.exports={createWebFileChooserPrototype};
