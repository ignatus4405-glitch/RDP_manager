'use strict';
const { db } = require('./db');
const { createRdpCertificatePins } = require('./rdp-certificate-pins');
const { createCertificateConfirmations } = require('./rdp-certificate-confirmations');
const { createRdpCertificateTrust } = require('./rdp-certificate-trust');
const { createRdpCertificateService } = require('./rdp-certificate-service');

const pins = createRdpCertificatePins(db);
const trust = createRdpCertificateTrust({pins, confirmations:createCertificateConfirmations()});
const service = createRdpCertificateService({
  validSession:(userId, tokenVersion, sessionId) => sessionId == null || require('./auth-session-runtime').sessions.valid(userId, tokenVersion, sessionId),
  lookupUser:id => db.prepare('SELECT disabled, must_change_password, token_version FROM users WHERE id = ?').get(id),
  lookupTarget:id => {
    const row = db.prepare("SELECT type, address, port FROM connections WHERE id = ? AND type = 'rdp'").get(id);
    if (!row) return null;
    let host = row.address, port = row.port == null ? 3389 : Number(row.port);
    if (host?.includes(':') && !require('node:net').isIP(host)) {
      const parsed = require('./rdp-gateway').parseDestination(host);
      host = parsed.host; port = parsed.port;
    }
    return {type:row.type, host, port};
  },
  connect:(host, port, request) => require('./rdp-gateway').performRDPHandshake(host, port, request),
  trust,
});
module.exports = { pins, service };
