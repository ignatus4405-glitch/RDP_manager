'use strict';
const { randomUUID } = require('node:crypto');

// Exceptions may contain SQL, paths, input, tokens, or passwords, including in
// their stack. Log an opaque correlation ID only; never format the exception.
function handleServerError(_err, req, res, next) {
  const id = randomUUID();
  console.error(`Внутренняя ошибка сервера. Идентификатор: ${id}`);
  if (res.headersSent) return next(new Error(`Внутренняя ошибка сервера (${id})`));
  if (res.destroyed || req.aborted) return;
  return res.status(500).json({ error: 'Внутренняя ошибка сервера', code: 'INTERNAL_ERROR', error_id: id });
}

module.exports = { handleServerError };
