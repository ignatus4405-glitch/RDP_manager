'use strict';
// Registration is intentionally separate from activation: an absent controller
// fails closed. The lock window's verify/exit implementations validate its
// exact sender frame; session lifecycle commands require the main document.
function registerLockIpc({ipcMain, getCoordinator, requireClientWindow, getRecoveryService = () => null}) {
  if (!ipcMain || typeof ipcMain.handle !== 'function' || typeof getCoordinator !== 'function' || typeof requireClientWindow !== 'function' || typeof getRecoveryService !== 'function') throw new TypeError('Invalid lock IPC');
  ipcMain.handle('idle-lock-interaction-revision', event => {
    requireClientWindow(event);
    const coordinator = getCoordinator();
    return coordinator?.isLocked() ? null : (coordinator?.securityRevision() ?? 0);
  });
  ipcMain.handle('idle-lock-session-start', (event, server, token) => {
    requireClientWindow(event);
    const coordinator=getCoordinator(), service=getRecoveryService();
    return coordinator && service && service.canActivate(server,token) === true ? coordinator.start(server,token) : false;
  });
  ipcMain.handle('idle-lock-session-policy', (event, token) => {
    requireClientWindow(event);
    const coordinator=getCoordinator();
    return coordinator ? coordinator.updatePolicy(token) : false;
  });
  ipcMain.handle('idle-lock-session-stop', event => {
    requireClientWindow(event);
    const coordinator=getCoordinator();
    if (coordinator?.isLocked()) return false;
    const stopped = coordinator ? coordinator.stop() : false;
    const service = getRecoveryService();
    const cancelled = service ? service.cancelPending() : false;
    return stopped || cancelled;
  });
  ipcMain.handle('idle-lock-window-verify', (event, password) => {
    const coordinator=getCoordinator();
    if (!coordinator) throw new Error('Недопустимый отправитель IPC.');
    return coordinator.verify(event,password);
  });
  ipcMain.handle('idle-lock-window-cancel-exit', event => {
    const coordinator=getCoordinator();
    if (!coordinator) throw new Error('Недопустимый отправитель IPC.');
    return coordinator.cancelExitConfirmation(event);
  });
  ipcMain.handle('idle-lock-window-exit', (event, force) => {
    const coordinator=getCoordinator();
    if (!coordinator) throw new Error('Недопустимый отправитель IPC.');
    return coordinator.exit(event,force);
  });
}
module.exports = {registerLockIpc};
