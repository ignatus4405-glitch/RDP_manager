'use strict';

// Invoked directly after express.json: never log error objects, which can carry
// arbitrary request bodies or attacker-controlled strings.
const ERRORS = Object.freeze({
  'entity.parse.failed': [400, 'INVALID_JSON', 'Некорректный JSON в запросе'],
  'entity.too.large': [413, 'BODY_TOO_LARGE', 'Тело запроса слишком велико'],
  'request.size.invalid': [400, 'INVALID_BODY_SIZE', 'Некорректный размер тела запроса'],
  'encoding.unsupported': [415, 'UNSUPPORTED_ENCODING', 'Кодирование тела запроса не поддерживается'],
  'charset.unsupported': [415, 'UNSUPPORTED_CHARSET', 'Кодировка запроса не поддерживается'],
  'Z_DATA_ERROR': [400, 'INVALID_ENCODING', 'Некорректные сжатые данные запроса'],
  'Z_BUF_ERROR': [400, 'INVALID_ENCODING', 'Некорректные сжатые данные запроса'],
});

function handleJsonError(err, req, res, next) {
  if (res.headersSent) return next(new Error('Ошибка обработки тела запроса'));
  // A disconnected client cannot receive a response, and the original error
  // must not be passed on to the generic logger.
  if (res.destroyed || req.aborted) return;
  const key = Object.hasOwn(ERRORS, err?.type) ? err.type : err?.code;
  const result = Object.hasOwn(ERRORS, key) ? ERRORS[key] : null;
  if (!result) {
    console.error('Не удалось обработать тело запроса.');
    return res.status(500).json({ error: 'Внутренняя ошибка сервера', code: 'INTERNAL_ERROR' });
  }
  return res.status(result[0]).json({ error: result[2], code: result[1] });
}

module.exports = { handleJsonError };
