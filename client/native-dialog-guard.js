'use strict';
// Cancels the EFFECT of native dialogs crossing a lock transition. Electron's
// native dialogs may remain visible and interactive unless the supplied
// backend independently supports cancellation; this wrapper is not itself
// a visual screen lock.
function createNativeDialogGuard(dialog) {
  if (!dialog) throw new TypeError('Invalid dialog');
  let locked = false, generation = 0, active = 0;
  function lock() { locked = true; generation++; try { dialog.cancelAll?.(); } catch { /* Results remain invalid; active dialog blocks reveal. */ } }
  function unlock() { locked = false; }
  async function run(method, window, options, cancelled) {
    if (locked || !window || window.isDestroyed()) return cancelled;
    const revision = generation;
    active++;
    try {
      const result = await dialog[method](window, options);
      if (locked || revision !== generation || window.isDestroyed()) return cancelled;
      return result;
    } catch (error) {
      if (locked || revision !== generation || window.isDestroyed()) return cancelled;
      throw error;
    } finally { active--; }
  }
  function showMessageBox(window, options) {
    // A cancellation must never map to a destructive/affirmative button.
    if (!Array.isArray(options?.buttons) || !Number.isInteger(options.cancelId) || options.cancelId < 0 || options.cancelId >= options.buttons.length) throw new TypeError('Explicit cancel button required');
    return run('showMessageBox', window, options, {response:options.cancelId, checkboxChecked:false});
  }
  function showOpenDialog(window, options) { return run('showOpenDialog', window, options, {canceled:true,filePaths:[]}); }
  function showSaveDialog(window, options) { return run('showSaveDialog', window, options, {canceled:true,filePath:undefined}); }
  function showPrompt(window, options) { return run('showPrompt', window, options, {canceled:true,value:undefined}); }
  return {lock, unlock, showMessageBox, showOpenDialog, showSaveDialog, showPrompt, isLocked:() => locked, activeCount:() => active};
}
module.exports = {createNativeDialogGuard};
