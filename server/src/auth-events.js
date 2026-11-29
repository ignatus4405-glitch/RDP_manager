'use strict';
const { EventEmitter } = require('node:events');
// Per-process notification closes local RDP sessions promptly; the gateway's
// periodic database check also detects changes made by another process.
module.exports = new EventEmitter();
