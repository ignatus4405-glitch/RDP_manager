'use strict';
const { createTokenSecretProvider } = require('../../src/token-secret');
const provider = createTokenSecretProvider({ dataDir: process.argv[2], env: {} });
process.send('ready');
process.on('message', () => {
  try { process.send({ value: provider() }, () => process.disconnect()); }
  catch (error) { process.send({ error: error.message }, () => process.disconnect()); }
});
