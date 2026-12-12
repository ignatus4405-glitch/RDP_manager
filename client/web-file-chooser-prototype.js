'use strict';
// Experimental test-only Chromium DevTools file-chooser interception.
// Not connected to the application or packaged: in particular, cross-process
// frames, browser/DevTools detach and in-flight DOM commands require further
// investigation before this can serve as a lock boundary.
function createWebFileChooserPrototype({contents, window, dialogs, isLocked, onFailure = () => {}}) {
  if (!contents?.debugger || !window || typeof dialogs?.showOpenDialog !== 'function' || typeof isLocked !== 'function') throw new TypeError('Invalid chooser dependencies');
  const debug = contents.debugger;
  let enabled = false, closed = false, pending = false, revision = 0;
  const fail = error => { try { onFailure(error); } catch {} };
  function invalidate() { revision++; }
  async function choose(params) {
    if (!enabled || closed || pending || isLocked() || !Number.isSafeInteger(params?.backendNodeId) || params.backendNodeId <= 0 || !['selectSingle','selectMultiple'].includes(params.mode)) return;
    pending = true;
    const current = revision;
    try {
      const result = await dialogs.showOpenDialog(window, {title:'Выберите файлы для веб-сайта',properties:params.mode === 'selectMultiple' ? ['openFile','multiSelections'] : ['openFile']});
      if (closed || !enabled || isLocked() || current !== revision || result?.canceled || !Array.isArray(result?.filePaths) || !result.filePaths.length || result.filePaths.some(p=>typeof p!=='string' || !p)) return;
      if (params.mode === 'selectSingle' && result.filePaths.length !== 1) return;
      await debug.sendCommand('DOM.setFileInputFiles',{files:result.filePaths,backendNodeId:params.backendNodeId});
    } catch (error) { if (!closed && !isLocked() && current === revision) fail(error); }
    finally { pending = false; }
  }
  function message(_event,method,params) { if (method === 'Page.fileChooserOpened') void choose(params); }
  function detached() { if (closed) return; enabled = false; invalidate(); fail(new Error('Web chooser debugger detached')); }
  function navigation(_event,_url,isInPlace,isMainFrame) { if (isMainFrame && !isInPlace) invalidate(); }
  async function start() {
    if (closed || enabled) throw new Error('Chooser already started or closed');
    debug.on('message',message);debug.on('detach',detached);contents.on('did-start-navigation',navigation);
    try {
      debug.attach('1.3');
      await debug.sendCommand('Page.enable');
      await debug.sendCommand('Page.setInterceptFileChooserDialog',{enabled:true});
      if (closed || !debug.isAttached()) throw new Error('Chooser debugger unavailable');
      enabled=true;
    } catch (error) { close(); throw error; }
  }
  function close() {
    if (closed) return;
    closed=true;enabled=false;invalidate();
    debug.removeListener('message',message);debug.removeListener('detach',detached);contents.removeListener('did-start-navigation',navigation);
    if (debug.isAttached()) { try { debug.detach(); } catch {} }
  }
  return {start,close,invalidate,isPending:()=>pending};
}
module.exports={createWebFileChooserPrototype};
