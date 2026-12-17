'use strict';
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory;
  else root.createSessionReauth = factory;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createSessionReauth({document, fetch, identity, accept, conceal = async()=>{}, reveal = async()=>{}, lockInteraction = null}) {
  const $ = id => document.getElementById(id);
  const dialog=$('sessionReauthDialog'), form=$('sessionReauthForm'), input=$('sessionReauthPassword'), error=$('sessionReauthError'), submit=$('sessionReauthSubmit');
  let pending=null, finish=null, generation=0, submitting=false, openSnapshot=null, openRevision=0, openLockRevision=null, inFlight=null;
  function same(snapshot, revision) {
    const current=identity();
    return generation===revision && current.epoch===snapshot.epoch && current.server===snapshot.server && current.sessionId===snapshot.sessionId && !current.closing;
  }
  function cancel() { generation++; inFlight?.abort(); if (finish) finish(false); }
  if (lockInteraction) lockInteraction.onLock(cancel);
  async function currentLockRevision(expected) {
    if (!lockInteraction) return true;
    try { return Number.isSafeInteger(expected) && await lockInteraction.revision() === expected; } catch { return false; }
  }
  $('sessionReauthCancel').addEventListener('click', cancel);
  dialog.addEventListener('cancel', event=>{event.preventDefault();cancel();});
  form.addEventListener('submit', async event=>{
    event.preventDefault();
    if (!finish || submitting) return;
    const snapshot=openSnapshot, revision=openRevision, lockRevision=openLockRevision, password=input.value;
    if (!snapshot || !same(snapshot,revision)) { cancel(); return; }
    input.value=''; error.textContent='';
    if (!password) { error.textContent='Введите пароль.'; input.focus(); return; }
    submitting=true; submit.disabled=true;
    const controller=new AbortController(); inFlight=controller;
    const timeout=setTimeout(()=>controller.abort(),8000);
    try {
      const response=await fetch(snapshot.server+'/api/auth/reauth', {method:'POST', credentials:'omit', cache:'no-store', redirect:'error', signal:controller.signal, headers:{'Content-Type':'application/json'}, body:JSON.stringify({username:snapshot.username,password,session_id:snapshot.sessionId})});
      const data=await response.json().catch(()=>({}));
      if (!await currentLockRevision(lockRevision) || !same(snapshot,revision) || !finish) { if (finish && openSnapshot===snapshot && openRevision===revision) cancel(); return; }
      if (!response.ok) { error.textContent=response.status===429 ? 'Слишком много попыток. Повторите позже.' : response.status===401 ? 'Пароль неверен или сеанс отозван. Попробуйте снова либо выйдите.' : 'Не удалось подтвердить сеанс. Проверьте сервер.'; return; }
      if (typeof data.token!=='string' || data.session_id!==snapshot.sessionId || data.user?.username!==snapshot.username || (snapshot.userId && data.user?.id!==snapshot.userId) || !accept(data,snapshot)) { error.textContent='Ответ сервера не соответствует текущему сеансу.'; return; }
      finish(true);
    } catch { if (same(snapshot,revision) && finish) error.textContent='Не удалось связаться с сервером. Подключения останутся открытыми, пока это возможно.'; }
    finally { clearTimeout(timeout); if (inFlight===controller) inFlight=null; submitting=false; submit.disabled=false; if (finish) input.focus(); }
  });
  async function open(failedToken) {
    const snapshot=identity();
    if (snapshot.token!==failedToken) return !!snapshot.token;
    if (pending) return pending;
    if (!snapshot.sessionId || !snapshot.username || snapshot.closing) return false;
    const revision=++generation;
    const operation=(async()=>{
      let hidden=false;
      try {
        const lockRevision=lockInteraction ? await lockInteraction.revision() : null;
        if ((lockInteraction && !Number.isSafeInteger(lockRevision)) || !same(snapshot,revision)) return false;
        await conceal(); hidden=true;
        if (!await currentLockRevision(lockRevision) || !same(snapshot,revision)) return false;
        return await new Promise(resolve=>{
          finish=value=>{ if (!finish) return; finish=null; openSnapshot=null; input.value=''; error.textContent=''; if (dialog.open) dialog.close(); resolve(value); };
          openSnapshot=snapshot; openRevision=revision; openLockRevision=lockRevision;
          $('sessionReauthUser').textContent=snapshot.username;
          error.textContent=''; input.value='';
          try { dialog.showModal(); input.focus(); } catch { finish(false); }
        });
      } catch { return false; } finally { if (hidden) { try { await reveal(); } catch { /* view remains hidden; never block sign-out */ } } }
    })();
    pending=operation;
    try { return await operation; } finally { if (pending===operation) pending=null; }
  }
  return {open,cancel};
});
