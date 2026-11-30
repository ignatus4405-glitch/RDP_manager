'use strict';
const { db, provisionInitialAdmin } = require('../../src/db');
process.send('ready');
process.once('message', async (password) => {
  try { process.send({ result: await provisionInitialAdmin(password) }); db.close(); process.disconnect(); }
  catch { process.exitCode = 1; process.disconnect(); }
});
