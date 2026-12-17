'use strict';
// All entry points belong to the trusted main frame; password proof is checked
// independently by the service, never accepted as a renderer-provided boolean.
function registerRecoveryIpc({ipcMain, getService, requireInteractiveClient, getCoordinator = () => null}) {
  if (!ipcMain || typeof ipcMain.handle !== 'function' || typeof getService !== 'function' || typeof requireInteractiveClient !== 'function' || typeof getCoordinator !== 'function') throw new TypeError('Invalid recovery IPC');
  ipcMain.handle('lock-recovery-status', event => {
    requireInteractiveClient(event);
    const service=getService();
    if (!service) return {enabled:false};
    return {enabled:true,...service.arm(),lockEnabled:!!getCoordinator()};
  });
  ipcMain.handle('lock-recovery-bind', (event, server, token) => {
    requireInteractiveClient(event);
    const service=getService();
    return service ? service.bind(server,token) : false;
  });
  ipcMain.handle('lock-recovery-activate', async (event, server, token) => {
    requireInteractiveClient(event);
    const service=getService(), coordinator=getCoordinator();
    if (!service || !coordinator || service.canActivate(server,token) !== true) return false;
    if (coordinator.isActive() && !coordinator.stop()) return false;
    return coordinator.start(server,token);
  });
  ipcMain.handle('lock-recovery-confirm-password', (event, password) => {
    requireInteractiveClient(event);
    const service=getService();
    return service ? service.verifyAndClear(password) : false;
  });
}
module.exports = {registerRecoveryIpc};
