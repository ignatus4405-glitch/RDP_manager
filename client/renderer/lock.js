'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const form=$('unlockForm'), input=$('unlockPassword'), error=$('unlockError'), submit=$('unlockButton'), exit=$('exitButton');
  let busy=false;
  const messages={invalid:'Неверный пароль или сеанс отозван.', limited:'Слишком много попыток. Повторите позже.', offline:'Не удалось проверить пароль. Проверьте доступность сервера.', expired:'Сеанс недоступен. Выйдите из приложения и войдите снова.', busy:'Проверка уже выполняется.', stale:'Состояние сеанса изменилось.'};
  function setBusy(value) { busy=value; submit.disabled=value; exit.disabled=value; input.disabled=value; }
  form.addEventListener('submit',async event=>{
    event.preventDefault(); if (busy) return;
    const password=input.value; input.value=''; error.textContent='';
    if (!password) { error.textContent='Введите пароль.'; input.focus(); return; }
    setBusy(true);
    try { const result=await window.lockWindow.verify(password); if (!result?.ok) error.textContent=messages[result?.code] || messages.offline; }
    catch { error.textContent=messages.offline; }
    finally { setBusy(false); input.focus(); }
  });
  exit.addEventListener('click',async()=>{
    if (busy || !window.confirm('Выйти из приложения? Встроенные удалённые подключения будут закрыты. Серверный сеанс может остаться действительным; при следующем входе потребуется пароль.')) return;
    error.textContent=''; setBusy(true);
    try {
      let result=await window.lockWindow.exit(false);
      if (result?.code==='unconfirmed') {
        if (!window.confirm('Не удалось подтвердить отзыв серверного сеанса или удалить сохранённый вход. Серверный сеанс может остаться активным. Всё равно закрыть приложение?')) { await window.lockWindow.cancelExit(); return; }
        result=await window.lockWindow.exit(true);
      }
      if (!result?.ok) error.textContent='Не удалось безопасно завершить сеанс. Повторите попытку.';
    } catch { error.textContent='Не удалось безопасно завершить сеанс. Повторите попытку.'; }
    finally { setBusy(false); input.focus(); }
  });
})();
