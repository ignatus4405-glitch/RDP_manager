'use strict';

// A negative sample is not evidence that Windows did not display progress:
// the UI may use an unrecognised class or be missed between samples.
function interpretProgressProbe(raw) {
  const text = String(raw).replace(/^\uFEFF/, '').trim();
  const match = /^explorer=(True|False);operation=(True|False);progressbar=(True|False);samples=([0-9]+)$/i.exec(text);
  if (!match) throw new Error('Invalid Explorer progress monitor result');
  const explorer = match[1].toLowerCase() === 'true';
  const operation = match[2].toLowerCase() === 'true';
  const progressbar = match[3].toLowerCase() === 'true';
  const samples = Number(match[4]);
  if (!Number.isSafeInteger(samples) || (progressbar && !operation)) throw new Error('Inconsistent Explorer progress monitor result');
  return { explorer, operation, progressbar, samples, outcome: samples > 0 && explorer && operation ? 'observed' : 'inconclusive' };
}
module.exports = { interpretProgressProbe };
