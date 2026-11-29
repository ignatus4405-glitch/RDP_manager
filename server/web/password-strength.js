'use strict';
(function (root) {
  function describe(value) {
    const length = Array.from(value).length;
    if (!length) return 'Оценка сложности: введите пароль или длинную уникальную фразу.';
    if (length < 12) return `Оценка сложности: слишком короткий (${length} из 12 символов).`;
    if (!value.trim()) return 'Пароль не может состоять только из пробелов.';
    if (/^(.)\1+$/u.test(value)) return 'Оценка сложности: слабый, одинаковые символы легко угадать.';
    if (length >= 20) return 'Оценка сложности: длинный пароль или фраза. Избегайте распространённых комбинаций.';
    return 'Оценка сложности: базовая длина достигнута; длинная уникальная фраза надёжнее.';
  }
  function bind(input, output) {
    const update = () => { output.textContent = describe(input.value); };
    input.addEventListener('input', update);
    update();
  }
  root.passwordStrength = { describe, bind };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.passwordStrength;
})(globalThis);
