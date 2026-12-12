'use strict';
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory;
  else root.createLockSettingsUI = factory;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createLockSettingsUI({document, api, identity, onSaved = () => {}}) {
  const $ = id => document.getElementById(id);
  const form=$('lockSettingsForm'), minutes=$('lockSettingsMinutes'), save=$('lockSettingsSave'), status=$('lockSettingsStatus');
  let generation=0, busy=false, loaded=false;
  function same(snapshot, version) {
    const current=identity();
    return generation===version && current.user===snapshot.user && current.user?.role==='admin' && current.server===snapshot.server && current.epoch===snapshot.epoch;
  }
  function reset() { generation++; busy=false; loaded=false; minutes.value=''; minutes.disabled=true; save.disabled=true; status.textContent=''; }
  function valid(value) { return Number.isSafeInteger(value) && value >= 1 && value <= 1440; }
  async function load() {
    if (busy) return;
    const snapshot=identity(), version=++generation;
    loaded=false; minutes.value=''; minutes.disabled=true; save.disabled=true;
    if (snapshot.user?.role !== 'admin') { status.textContent=''; return; }
    busy=true; status.textContent='Загрузка настройки…';
    try {
      const data=await api('/security/lock-settings', {noStore:true});
      if (!same(snapshot,version)) return;
      if (!valid(data?.idle_minutes)) throw new Error('invalid setting');
      minutes.value=String(data.idle_minutes); loaded=true; status.textContent='';
    } catch { if (same(snapshot,version)) status.textContent='Не удалось загрузить настройку. Проверьте подключение и поддержку сервером.'; }
    finally { if (same(snapshot,version)) { busy=false; minutes.disabled=!loaded; save.disabled=!loaded; } }
  }
  form.addEventListener('submit', async event=>{
    event.preventDefault();
    const snapshot=identity(), version=generation;
    if (busy || !loaded || !same(snapshot,version)) return;
    const value=minutes.value.trim(), number=Number(value);
    if (!/^[0-9]{1,4}$/.test(value) || !valid(number)) { status.textContent='Введите целое число от 1 до 1440 минут.'; return; }
    busy=true; minutes.disabled=true; save.disabled=true; status.textContent='Сохранение…';
    try {
      const result=await api('/security/lock-settings', {method:'PUT',body:{idle_minutes:number},noStore:true});
      if (!same(snapshot,version)) return;
      if (result?.idle_minutes!==number) throw new Error('invalid response');
      minutes.value=String(number); status.textContent='Настройка сохранена на сервере.';
      try { await onSaved(); } catch { /* periodic retry; server setting is already saved */ }
    } catch { if (same(snapshot,version)) status.textContent='Сервер не подтвердил сохранение. Обновите настройку и проверьте соединение.'; }
    finally { if (same(snapshot,version)) { busy=false; minutes.disabled=false; save.disabled=false; } }
  });
  return {load,reset};
});
