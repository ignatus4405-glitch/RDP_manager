'use strict';

const CODES = Object.freeze({
  400: 'BAD_REQUEST', 401: 'UNAUTHORIZED', 403: 'FORBIDDEN', 404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED', 409: 'CONFLICT', 413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE', 429: 'RATE_LIMITED', 500: 'INTERNAL_ERROR',
  503: 'SERVICE_UNAVAILABLE',
});

// Install before the limiter and JSON parser, so all API error responses get
// a stable machine-readable code without changing successful response bodies.
function apiErrorFormat(_req, res, next) {
  const json = res.json;
  res.json = function (body) {
    if (this.statusCode >= 400 && body && typeof body === 'object' && !Array.isArray(body)) {
      // 5xx responses may originate in external libraries; never echo their
      // messages, which may include paths, SQL, credentials or request data.
      const message = this.statusCode >= 500
        ? (this.statusCode === 503 ? 'Сервер временно занят. Повторите попытку позже.' : 'Внутренняя ошибка сервера')
        : (typeof body.error === 'string' && body.error ? body.error : 'Не удалось выполнить запрос.');
      const code = typeof body.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(body.code)
        ? body.code : (CODES[this.statusCode] || 'REQUEST_FAILED');
      // Keep the correlation ID only, never arbitrary error object fields.
      const formatted = { error: message, code };
      if (typeof body.error_id === 'string' && /^[0-9a-f-]{36}$/i.test(body.error_id)) formatted.error_id = body.error_id;
      return json.call(this, formatted);
    }
    return json.call(this, body);
  };
  next();
}
module.exports = { apiErrorFormat };
