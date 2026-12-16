'use strict';
// Explicit Windows source-mode test integration, not a production security
// boundary. The caller must keep privileged content hidden on startup failure.
const {createApplicationIdleController} = require('./application-idle-controller');
const {createWindowsActivitySource} = require('./windows-activity-source');

function createWindowsApplicationIdleFactory({getMainWindow, executable, sourceFactory = createWindowsActivitySource} = {}) {
  if (typeof getMainWindow !== 'function' || typeof executable !== 'string' || !executable || typeof sourceFactory !== 'function') throw new TypeError('Invalid Windows idle factory dependencies');
  return options => createApplicationIdleController({
    ...options,
    startInput: callbacks => {
      const window = getMainWindow();
      if (!window || window.isDestroyed()) throw new Error('Окно приложения недоступно.');
      const raw = window.getNativeWindowHandle();
      if (!Buffer.isBuffer(raw) || (raw.length !== 4 && raw.length !== 8)) throw new Error('Недопустимый дескриптор окна.');
      const handle = (raw.length === 8 ? raw.readBigUInt64LE() : BigInt(raw.readUInt32LE())).toString();
      return sourceFactory({executable, handle})(callbacks);
    },
  });
}
module.exports = {createWindowsApplicationIdleFactory};
