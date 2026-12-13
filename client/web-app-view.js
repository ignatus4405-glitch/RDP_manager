'use strict';
const { randomUUID, X509Certificate } = require('node:crypto');
const { parseWebUrl, fillLogin } = require('./web-app-security');

function createWebAppView(getWindow, electron = require('electron'), dialogs = electron.dialog, {createChooser = null} = {}) {
  if (createChooser !== null && typeof createChooser !== 'function') throw new TypeError('Invalid web chooser');
  const { WebContentsView, session, app } = electron;
  let active = null, locked = false;
  const lockOwners = new Set();
  // Closing/replacing a view does not settle an already-sent CDP command.
  // Retain its guard until it reports that all work has actually finished.
  const retiredChoosers = new Set();
  let chooserCloseFailed = false, pendingCredentialFills = 0;
  function close(id) {
    if (id && active?.id !== id) return;
    const state = active; active = null;
    if (!state) return;
    state.credentials = null;
    if (state.chooser) {
      retiredChoosers.add(state.chooser);
      try { state.chooser.close(); } catch { chooserCloseFailed = true; }
    }
    if (state.certificateHandler) app.removeListener('certificate-error', state.certificateHandler);
    if (!state.window.isDestroyed()) state.window.contentView.removeChildView(state.view);
    if (!state.view.webContents.isDestroyed()) state.view.webContents.close();
    void state.session.clearStorageData().catch(() => {});
  }
  function report(state, message) {
    if (active === state && !state.window.isDestroyed()) state.window.webContents.send('web-app-event', { id: state.id, message: state.certificateAccepted ? `Сертификат принят вручную · ${message}` : message, origin: (() => { try { return new URL(state.view.webContents.getURL()).origin; } catch { return ''; } })() });
  }
  function bounds(id, rect) {
    if (!active || active.id !== id) return;
    if (!rect || !['x','y','width','height'].every((key) => Number.isFinite(rect[key]))) throw new Error('Некорректный размер окна.');
    const [width, height] = active.window.getContentSize();
    const x = Math.max(0, Math.min(width, Math.round(rect.x))), y = Math.max(0, Math.min(height, Math.round(rect.y)));
    active.view.setBounds({ x, y, width: Math.max(0, Math.min(width - x, Math.round(rect.width))), height: Math.max(0, Math.min(height - y, Math.round(rect.height))) });
  }
  function open(options) {
    if (locked) throw new Error('Приложение заблокировано.');
    const url = parseWebUrl(options?.url);
    if (typeof options.username !== 'string' || options.username.length > 150 || typeof options.password !== 'string' || Buffer.byteLength(options.password) > 8192) throw new Error('Некорректные учётные данные.');
    const win = getWindow(); if (!win || win.isDestroyed()) throw new Error('Окно недоступно.');
    close();
    // A non-persistent, per-opening partition shares neither cookies nor storage with the manager or other sites.
    const ses = session.fromPartition(`web-app-${randomUUID()}`, { cache: false });
    ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    ses.on('will-download', (event) => event.preventDefault());
    ses.webRequest.onBeforeRequest((details, callback) => {
      if (details.resourceType === 'mainFrame') {
        if (createChooser && active?.bootstrap && details.url === 'about:blank') return callback({ cancel: false });
        try { parseWebUrl(details.url); } catch { return callback({ cancel: true }); }
      }
      callback({ cancel: false });
    });
    const view = new WebContentsView({ webPreferences: { session: ses, nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true } });
    const state = { id: randomUUID(), window: win, view, session: ses, issue: null, certificateAccepted: false, navigation: 0, bootstrap: !!createChooser, chooser: null, chooserReady: false, pendingUrl: createChooser ? url.href : null, credentials: options.password && options.username ? { username: options.username, password: options.password, origin: url.origin } : null };
    active = state; win.contentView.addChildView(view);
    // Do not collect URLs, response bodies or console text: these may contain secrets.
    const resourceTypes = new Set(['script', 'stylesheet', 'xhr', 'fetch']);
    function issue(message) { if (active !== state || state.issue) return; state.issue = message; report(state, message); }
    ses.webRequest.onErrorOccurred((details) => {
      if (!resourceTypes.has(details.resourceType) || details.error === 'net::ERR_ABORTED') return;
      const certificate = typeof details.error === 'string' && details.error.startsWith('net::ERR_CERT_');
      issue(certificate ? 'Ошибка сертификата при загрузке ресурсов страницы. Проверьте доверие к сертификату.' : 'Не удалось загрузить ресурс страницы. Проверьте доступность приложения.');
    });
    ses.webRequest.onCompleted((details) => {
      if (details.resourceType === 'mainFrame' && details.statusCode >= 400) issue(`Сервер вернул HTTP ${details.statusCode}. Проверьте адрес и приложение.`);
      else if (resourceTypes.has(details.resourceType) && details.statusCode >= 400) issue(`Ресурс страницы вернул HTTP ${details.statusCode}. Приложение может работать неправильно.`);
    });
    try { bounds(state.id, options.bounds); } catch (error) { close(state.id); throw error; }
    const wc = view.webContents;
    // Exception is bound to this webContents, configured HTTPS origin and exact
    // certificate, and exists only in this temporary partition. Never suppress TLS
    // errors for the manager, unrelated hosts, redirects, or other windows.
    const approved = new Set(), pending = new Map();
    state.certificateHandler = (event, contents, requestUrl, error, certificate, callback) => {
      if (contents !== wc || active !== state) return;
      event.preventDefault();
      if (locked) { callback(false); return; }
      let request, fingerprint;
      try {
        request = parseWebUrl(requestUrl);
        if (request.origin !== url.origin || typeof error !== 'string' || !/^net::ERR_CERT_[A-Z_]+$/.test(error)) throw new Error('Unexpected certificate error');
        fingerprint = new X509Certificate(certificate.data).fingerprint256;
      } catch { callback(false); return; }
      if (approved.has(fingerprint)) { callback(true); return; }
      const revision = state.navigation;
      let decision = pending.get(fingerprint);
      if (!decision) {
        const detail = `Адрес: ${url.origin}\nПричина: ${error}\nSHA-256: ${fingerprint}\n\nСертификат не подтверждён системой. Злоумышленник может перехватить логин, пароль и данные. Сверьте отпечаток с администратором по независимому каналу. Исключение действует только в этом открытом веб-окне. Сохранённые логин и пароль могут быть автоматически заполнены на сайте.`;
        decision = Promise.resolve().then(() => dialogs.showMessageBox(win, { type: 'warning', title: 'Недоверенный сертификат', message: 'Продолжить на сайт с недоверенным сертификатом?', detail, buttons: ['Отмена', 'Всё равно перейти'], defaultId: 0, cancelId: 0, noLink: true })).then((result) => result.response === 1).catch(() => false);
        pending.set(fingerprint, decision);
        void decision.then(() => { if (pending.get(fingerprint) === decision) pending.delete(fingerprint); });
      }
      void decision.then((accepted) => {
        if (!accepted || locked || active !== state || wc.isDestroyed() || state.navigation !== revision) { callback(false); return; }
        approved.add(fingerprint); state.certificateAccepted = true;
        callback(true);
      });
    };
    app.on('certificate-error', state.certificateHandler);
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (event, target) => { try { parseWebUrl(target); } catch { event.preventDefault(); report(state, 'Разрешены только HTTPS-страницы.'); } });
    wc.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => { if (isMainFrame && !isInPlace) { state.issue = null; state.navigation++; } });
    wc.on('did-navigate', () => { if (!state.issue) report(state, 'Страница открыта.'); });
    wc.on('render-process-gone', () => issue('Процесс страницы завершился. Попробуйте обновить страницу.'));
    wc.on('console-message', (_event, details) => { if (details?.level === 'error' || details === 3) issue('Ошибка скрипта веб-приложения. Проверьте работу в обычном браузере.'); });
    wc.on('did-finish-load', async () => {
      if (active !== state || state.bootstrap) return;
      if (locked) { state.credentials = null; return; }
      const creds = state.credentials; state.credentials = null;
      if (!creds) { if (!state.issue) report(state, 'Загрузка завершена. Если экран пуст, проверьте приложение в браузере.'); return; }
      const revision = state.navigation;
      try { if (new URL(wc.getURL()).origin !== creds.origin) { report(state, 'Адрес изменился: введите данные вручную.'); return; } }
      catch { report(state, 'Не удалось заполнить форму; войдите вручную.'); return; }
      // The renderer command is not cancellable once sent. Keep its barrier
      // even if the view is closed or replaced before its promise settles.
      pendingCredentialFills++;
      try {
        const code = `(${fillLogin.toString()})(${JSON.stringify(creds.origin)},${JSON.stringify(creds.username)},${JSON.stringify(creds.password)})`;
        const result = await wc.executeJavaScriptInIsolatedWorld(1234, [{ code }]);
        if (active === state && !locked && state.navigation === revision && !state.issue) report(state, result ? 'Данные заполнены; проверьте и войдите.' : 'Форма не распознана: введите данные вручную.');
      } catch { if (active === state && !locked && state.navigation === revision && !state.issue) report(state, 'Не удалось заполнить форму; войдите вручную.'); }
      finally { pendingCredentialFills--; }
    });
    wc.on('did-fail-load', (_event, code, _description, _url, mainFrame) => { if (mainFrame && code !== -3) { state.credentials = null; state.issue = null; issue('Не удалось загрузить страницу. Проверьте адрес и сертификат.'); } });
    if (createChooser) {
      // This is restricted to an explicitly enabled, unpackaged Windows test.
      // Never load the site until interception is installed, even on failure.
      try {
        state.chooser = createChooser({contents:wc,window:win,dialogs,isLocked:()=>locked,
          onFailure:()=>{ if (active === state) { report(state,'Защита выбора файлов недоступна; веб-страница закрыта.'); close(state.id); } },
          onUnsupported:reason=>report(state,reason === 'directory' ? 'Выбор папок в экспериментальном режиме недоступен.' : 'Этот диалог сайта в экспериментальном режиме недоступен.'),
        });
        Promise.resolve(wc.loadURL('about:blank')).then(async()=>{
          if (active !== state) return;
          await state.chooser.start();
          if (active !== state) return;
          state.bootstrap=false;state.chooserReady=true;loadPending(state);
        }).catch(()=>{ if (active === state) { report(state,'Защита выбора файлов недоступна; веб-страница закрыта.'); close(state.id); } });
      } catch (error) { close(state.id); throw error; }
    } else void wc.loadURL(url.href).catch(() => {});
    return { id: state.id };
  }
  function loadPending(state) {
    if (active !== state || locked || !state.chooserReady || !state.pendingUrl) return;
    const target=state.pendingUrl;state.pendingUrl=null;
    void state.view.webContents.loadURL(target).catch(() => {});
  }
  function action(id, command) {
    if (locked) return;
    if (!active || active.id !== id || active.bootstrap || active.pendingUrl) return;
    const wc = active.view.webContents;
    if (command === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    else if (command === 'reload') { active.issue = null; report(active, 'Повторная загрузка…'); wc.reload(); }
  }
  // Called by the future main-process lock controller. Hiding the native view
  // must not close its webContents or clear its partition/session.
  function setLocked(value, owner = 'legacy') {
    if (typeof value !== 'boolean' || !['legacy', 'reauth', 'idle-lock'].includes(owner)) throw new TypeError('Invalid lock state');
    if (value) lockOwners.add(owner); else lockOwners.delete(owner);
    locked = lockOwners.size !== 0;
    if (active) {
      if (value) { active.navigation++; active.credentials = null; active.chooser?.invalidate(); }
      active.view.setVisible(!locked);
      if (!locked) loadPending(active);
    }
  }
  // A chooser command may still be in flight after its native dialog closes.
  // Keep the lock screen up until it has settled. This does not cancel an
  // already-dispatched Chromium command or prove when its side effects occur.
  function hasPendingInteractions() {
    let pending = chooserCloseFailed || pendingCredentialFills !== 0;
    for (const chooser of retiredChoosers) {
      try {
        if (chooser.isPending() === false) retiredChoosers.delete(chooser);
        else pending = true;
      } catch { pending = true; }
    }
    if (active?.chooser) {
      try { if (active.chooser.isPending() !== false) pending = true; }
      catch { pending = true; }
    }
    return pending;
  }
  return { open, close, bounds, action, setLocked, hasPendingInteractions };
}
module.exports = { createWebAppView };
