'use strict';
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory;
  else root.createRdpSelectedFilePicker = factory;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createRdpSelectedFilePicker({bridge,lockInteraction,getActive,readClipboard,onSelected,onError}) {
  let busy=false;
  const same=(a,b)=>!!a && !!b && a.attempt===b.attempt && a.session===b.session && a.transfer===b.transfer;
  return async function choose() {
    if (busy) return;
    const active=getActive();if (!active?.session || !active.transfer) return;
    busy=true;
    let revision;
    try {
      revision=await lockInteraction.revision();
      if (revision===null || !Number.isSafeInteger(revision) || !same(active,getActive())) return;
      const selected=await bridge.chooseFiles();
      if (!selected || !same(active,getActive())) return;
      if (await lockInteraction.revision()!==revision || !same(active,getActive())) return;
      const localText=await readClipboard();
      if (!same(active,getActive())) return;
      const currentRevision=await lockInteraction.revision();
      if (currentRevision!==revision || !same(active,getActive())) return;
      const files=selected.map(file=>({...file,slice(start,end){return {arrayBuffer:async()=>{
        const bytes=await bridge.readSelectedFile(file.id,start,end-start);
        return new Uint8Array(bytes).buffer;
      }};}}));
      onSelected(active,files,localText);
    } catch(error) {
      // A cancelled or stale operation must not surface an error behind the lock.
      try { if (Number.isSafeInteger(revision) && same(active,getActive()) && await lockInteraction.revision()===revision && same(active,getActive())) onError(error); } catch { /* Fail closed. */ }
    }
    finally { busy=false; }
  };
});
