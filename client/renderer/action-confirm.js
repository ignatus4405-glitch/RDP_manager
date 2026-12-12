'use strict';
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory;
  else root.confirmAction = factory({document:root.document, bridge:root.rdpManager?.lockInteraction});
})(typeof globalThis !== 'undefined' ? globalThis : this, function createActionConfirm({document, bridge}) {
  let pending = null, generation = 0;
  function cancel() { generation++; if (pending) pending(false); }
  if (bridge) bridge.onLock(cancel);
  return async function confirmAction(message) {
    if (pending || typeof message !== 'string') return false;
    const version = generation;
    let revision;
    try { revision = bridge ? await bridge.revision() : 0; } catch { return false; }
    if (version !== generation || revision === null || !Number.isSafeInteger(revision) || pending) return false;
    const dialog = document.createElement('dialog');
    dialog.className = 'session-reauth-dialog action-confirm-dialog';
    const text = document.createElement('p'); text.className = 'action-confirm-message'; text.textContent = message;
    const actions = document.createElement('div'); actions.className = 'sftp-dialog-actions';
    const no = document.createElement('button'), yes = document.createElement('button');
    no.type = yes.type = 'button'; no.className = 'btn-ghost'; yes.className = 'btn-primary';
    no.textContent = 'Отмена'; yes.textContent = 'Продолжить';
    actions.append(no, yes); dialog.append(text, actions); document.body.appendChild(dialog);
    const answer = await new Promise(resolve => {
      let done = false;
      const finish = value => {
        if (done) return; done = true;
        if (pending === finish) pending = null;
        try { if (dialog.open) dialog.close(); } catch {} dialog.remove(); resolve(value);
      };
      pending = finish;
      no.addEventListener('click', () => finish(false)); yes.addEventListener('click', () => finish(true));
      dialog.addEventListener('cancel', event => { event.preventDefault(); finish(false); });
      dialog.addEventListener('close', () => finish(false));
      try { dialog.showModal(); no.focus(); } catch { finish(false); }
    });
    if (!answer || version !== generation) return false;
    try { return !bridge || (await bridge.revision()) === revision && version === generation; }
    catch { return false; }
  };
});
