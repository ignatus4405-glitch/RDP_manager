'use strict';
(function (root) {
  // Returns false if the user has navigated away while the request/dialog was
  // open. Never continue to ticket issuance or start a session in that case.
  async function verifyRdpCertificate({connectionId, request, prompt, isCurrent}) {
    const certificate = await request('/rdp/certificate/inspect', {method:'POST', body:{connection_id:connectionId}, noStore:true});
    if (!isCurrent()) return false;
    if (certificate.decision === 'accept') return true;
    if (certificate.decision !== 'confirm') throw new Error('Не удалось проверить сертификат RDP-узла. Проверьте адрес, доверие к сертификату и доступность узла.');
    const fingerprint = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/;
    const validHost = value => typeof value === 'string' && value.length > 0 && value.length <= 253 && !/[\x00-\x20\x7f]/.test(value);
    const validPort = value => Number.isInteger(value) && value >= 1 && value <= 65535;
    const changed = certificate.reason === 'certificate_changed' || certificate.reason === 'target_changed';
    if (!fingerprint.test(certificate.fingerprint || '') || !validHost(certificate.host) || !validPort(certificate.port) ||
        !/^[A-Za-z0-9_-]{43}$/.test(certificate.challenge || '') ||
        (changed && (!fingerprint.test(certificate.previousFingerprint || '') || !validHost(certificate.previousHost) || !validPort(certificate.previousPort)))) {
      throw new Error('Сервер вернул некорректные данные сертификата.');
    }
    const warning = changed ? 'Сертификат или адрес RDP-узла изменился! Возможна подмена сервера.' : 'Сертификат RDP-узла самоподписанный и не подтверждён центром сертификации.';
    const old = changed ? `\n\nРанее подтверждён: ${certificate.previousHost}:${certificate.previousPort}\nSHA-256: ${certificate.previousFingerprint}` : '';
    if (!prompt(`${warning}\n\nУзел: ${certificate.host}:${certificate.port}\nSHA-256: ${certificate.fingerprint}${old}\n\nСверьте отпечаток с администратором узла по независимому каналу. Доверять этому сертификату?`)) throw new Error('Сертификат RDP-узла не подтверждён.');
    if (!isCurrent()) return false;
    await request('/rdp/certificate/confirm', {method:'POST',body:{connection_id:connectionId,challenge:certificate.challenge},noStore:true});
    return isCurrent();
  }
  if (typeof module !== 'undefined' && module.exports) module.exports={verifyRdpCertificate};
  if (root) root.verifyRdpCertificate=verifyRdpCertificate;
})(typeof window === 'undefined' ? null : window);
