'use strict';
(function (root) {
  // Returns false if the user has navigated away while the request/dialog was
  // open. Never continue to ticket issuance or start a session in that case.
  async function verifyRdpCertificate({connectionId, request, prompt, isCurrent}) {
    const certificate = await request('/rdp/certificate/inspect', {method:'POST', body:{connection_id:connectionId}, noStore:true});
    if (!isCurrent()) return false;
    if (certificate.decision === 'accept') return true;
    if (certificate.decision !== 'confirm') {
      // Only show fixed, non-sensitive messages; never interpolate server input.
      const messages = {
        probe_failed: 'Не удалось установить защищённое соединение с RDP-узлом с сервера RDP Manager. Проверьте адрес, порт и доступность RDP.',
        target_unavailable: 'RDP-подключение не найдено или его адрес некорректен. Проверьте карточку подключения.',
        target_changed: 'Адрес RDP-узла изменился во время проверки. Повторите подключение.',
        unauthorized: 'Сеанс пользователя больше не действителен. Войдите заново.',
        probe_capacity: 'Слишком много одновременных проверок RDP. Попробуйте снова позже.',
        confirmation_capacity: 'Слишком много ожидающих подтверждений сертификата. Попробуйте снова позже.',
        certificate_expired_or_not_yet_valid: 'Сертификат RDP-узла истёк или ещё не действует. Проверьте срок сертификата и время на сервере RDP Manager.',
        invalid_certificate: 'RDP-узел предоставил некорректный сертификат.',
        invalid_pin: 'Сохранённый отпечаток сертификата некорректен. Обратитесь к администратору.',
        untrusted_certificate: 'Сертификат RDP-узла не прошёл проверку доверия или имени. Проверьте цепочку сертификатов, доверенный центр и адрес узла.',
      };
      const message = Object.hasOwn(messages, certificate.reason) ? messages[certificate.reason] : 'Не удалось проверить сертификат RDP-узла. Проверьте адрес, доверие к сертификату и доступность узла.';
      throw new Error(message);
    }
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
    if (await prompt(`${warning}\n\nУзел: ${certificate.host}:${certificate.port}\nSHA-256: ${certificate.fingerprint}${old}\n\nСверьте отпечаток с администратором узла по независимому каналу. Доверять этому сертификату?`) !== true) throw new Error('Сертификат RDP-узла не подтверждён.');
    if (!isCurrent()) return false;
    await request('/rdp/certificate/confirm', {method:'POST',body:{connection_id:connectionId,challenge:certificate.challenge},noStore:true});
    return isCurrent();
  }
  if (typeof module !== 'undefined' && module.exports) module.exports={verifyRdpCertificate};
  if (root) root.verifyRdpCertificate=verifyRdpCertificate;
})(typeof window === 'undefined' ? null : window);
