'use strict';
// A client-provided routing token/cookie may contain a login. Do not send it
// to an unverified server. Preserve only the standard negotiation parameters;
// reject unsupported extensions rather than guessing what they contain.
function sanitizeX224Request(input) {
  if (!Buffer.isBuffer(input) || input.length < 19 || input.length > 260 || input[0] !== 3 || input[1] !== 0 ||
      input.readUInt16BE(2) !== input.length || input[4] !== input.length - 5 || input[5] !== 0xe0 ||
      !input.subarray(6, 11).equals(Buffer.alloc(5))) throw new Error('Invalid X.224 request');
  let offset = 11;
  if (input.subarray(offset, offset + 8).toString('ascii') === 'Cookie: ') {
    const end = input.indexOf('\r\n', offset + 8, 'ascii');
    if (end < 0) throw new Error('Invalid X.224 cookie');
    offset = end + 2;
  }
  if (input.length - offset !== 8 || input[offset] !== 1 || input.readUInt16LE(offset + 2) !== 8) throw new Error('Unsupported X.224 negotiation');
  const flags = input[offset + 1], protocols = input.readUInt32LE(offset + 4);
  // Correlation-info extensions and unknown bits are deliberately unsupported.
  if ((flags & ~0x03) || !protocols || (protocols & ~0x0b)) throw new Error('Unsupported RDP negotiation flags');
  const result = Buffer.from('030000130ee000000000000100080000000000', 'hex');
  result[12] = flags;
  result.writeUInt32LE(protocols, 15);
  return result;
}
module.exports = { sanitizeX224Request };
