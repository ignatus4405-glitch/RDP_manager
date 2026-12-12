'use strict';
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory;
  else root.createSessionReauth = factory;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createSessionReauth({document, fetch, identity, accept, conceal = async()=>{}, reveal = async()=>{}}) {
  const $ = id => document.getElementById(id);
  const dialog=$('sessionReauthDialog'), form=$('sessionReauthForm'), input=$('sessionReauthPassword'), error=$('sessionReauthError'), submit=$('sessionReauthSubmit');
  let pending=null, finish=null, generation=0, submitting=false, openSnapshot=null, openRevision=0;
  function same(snapshot, revision) {
    const current=identity();
    return generation===revision && current.epoch===snapshot.epoch && current.server===snapshot.server && current.sessionId===snapshot.sessionId && !current.closing;
  }
  function cancel() { generation++; if (finish) finish(false); }
  $('sessionReauthCancel').addEventListener('click', cancel);
  dialog.addEventListener('cancel', event=>{event.preventDefault();cancel();});
  form.addEventListener('submit', async event=>{
    event.preventDefault();
    if (!finish || submitting) return;
    const snapshot=openSnapshot, revision=openRevision, password=input.value;
    if (!snapshot || !same(snapshot,revision)) { cancel(); return; }
    input.value=''; error.textContent='';
    if (!password) { error.textContent='Введите пароль.'; input.focus(); return; }
    submitting=true; submit.disabled=true;
    try {
      const response=await fetch(snapshot.server+'/api/auth/reauth', {method:'POST', credentials:'omit', cache:'no-store', redirect:'error', signal:AbortSignal.timeout(8000), headers:{'Content-Type':'application/json'}, body:JSON.stringify({username:snapshot.username,password,session_id:snapshot.sessionId})});
      const data=await response.json().catch(()=>({}));
      if (!same(snapshot,revision) || !finish) { if (finish && openSnapshot===snapshot && openRevision===revision) cancel(); return; }
      if (!response.ok) { error.textContent=response.status===429 ? 'Слишком много попыток. Повторите позже.' : response.status===401 ? 'Пароль неверен или сеанс отозван. Попробуйте снова либо выйдите.' : 'Не удалось подтвердить сеанс. Проверьте сервер.'; return; }
      if (typeof data.token!=='string' || data.session_id!==snapshot.sessionId || data.user?.username!==snapshot.username || (snapshot.userId && data.user?.id!==snapshot.userId) || !accept(data,snapshot)) { error.textContent='Ответ сервера не соответствует текущему сеансу.'; return; }
      finish(true);
    } catch { if (same(snapshot,revision) && finish) error.textContent='Не удалось связаться с сервером. Подключения останутся открытыми, пока это возможно.'; }
    finally { submitting=false; submit.disabled=false; if (finish) input.focus(); }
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
        await conceal(); hidden=true;
        if (!same(snapshot,revision)) return false;
        return await new Promise(resolve=>{
          finish=value=>{ if (!finish) return; finish=null; openSnapshot=null; input.value=''; error.textContent=''; if (dialog.open) dialog.close(); resolve(value); };
          openSnapshot=snapshot; openRevision=revision;
          $('sessionReauthUser').textContent=snapshot.username;
          error.textContent=''; input.value='';
          try { dialog.showModal(); input.focus(); } catch { finish(false); }
        });
      } finally { if (hidden) { try { await reveal(); } catch { /* view remains hidden; never block sign-out */ } } }
    })();
    pending=operation;
    try { return await operation; } finally { if (pending===operation) pending=null; }
  }
  return {open,cancel};
});
