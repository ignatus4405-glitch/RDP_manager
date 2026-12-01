'use strict';
const tls = require('node:tls');
// The gateway runs on the server machine: its OS trust store is relevant,
// not the renderer's. Keep Node's default roots (including configured extras)
// and add OS roots when the current Node runtime exposes them. Do not change
// global TLS settings or use an empty CA list on older Node versions.
function rdpCaRoots(source = tls) {
  if (typeof source.getCACertificates !== 'function') return undefined;
  try {
    const defaults = source.getCACertificates('default');
    const system = source.getCACertificates('system');
    if (!Array.isArray(defaults) || !Array.isArray(system) || defaults.length === 0) return undefined;
    return [...new Set([...defaults, ...system])];
  } catch { return undefined; }
}
const roots = rdpCaRoots();
// Reuse parsed roots: rebuilding a large trust store for every session blocks
// the event loop and makes a burst of simultaneous connections expensive.
const secureContext = roots ? tls.createSecureContext({ca: roots}) : undefined;
module.exports = {rdpCaRoots, secureContext};
