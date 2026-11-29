'use strict';

// A local, deliberately small denylist. It is not a breach database and cannot
// guarantee that a chosen password is unique or resistant to guessing.
const COMMON = new Set([
  'admin123', 'administrator', 'password', 'password1', 'password123', 'password1234', 'password12345',
  'passwordpassword', '123456789012', '1234567890123', '12345678901234', '123456789012345',
  '1234567890123456', '123456789123', '1234567890', '123456789', '12345678',
  'qwertyuiop', 'qwertyuiop123', 'qwerty123456', 'qwerty123456789', 'qwertyuiopasdf',
  'letmein', 'letmeinplease', 'welcome', 'welcome123', 'welcome1234', 'welcome12345',
  'changeme', 'changeme1234', 'changeme12345', 'changemeplease', 'defaultpassword',
  'iloveyou', 'iloveyou1234', 'iloveyou12345', 'monkeymonkey', 'dragon123456',
  'football1234', 'baseball1234', 'sunshine1234', 'princess1234', 'abc123abc123',
  'adminadmin123', 'administrator1', 'administrator123', 'adminadminadmin',
  '111111111111', '000000000000', 'aaaaaaaaaaaa', 'asdfghjkl123', 'парольпароль',
]);
function passwordPolicyError(password, username) {
  if (typeof password !== 'string' || password.length > 1024) return 'Пароль не должен превышать 1024 символа.';
  const normalized = password.normalize('NFKC').trim().toLowerCase();
  const login = String(username ?? '').normalize('NFKC').trim().toLowerCase();
  if (login && normalized === login) return 'Пароль не должен совпадать с логином.';
  if (COMMON.has(normalized)) return 'Этот пароль слишком распространён. Выберите другой.';
  if (Array.from(password).length < 12 || !normalized) return 'Пароль должен содержать не менее 12 символов и не состоять только из пробелов.';
  return null;
}
module.exports = { passwordPolicyError };
