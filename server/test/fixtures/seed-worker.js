'use strict';
const { db, seedDefaultAdmin } = require('../../src/db');
process.send('ready');
process.once('message', async () => {
  try { process.send({ result: await seedDefaultAdmin() }); db.close(); process.disconnect(); }
  catch (error) { console.error(error); process.exitCode = 1; process.disconnect(); }
});
