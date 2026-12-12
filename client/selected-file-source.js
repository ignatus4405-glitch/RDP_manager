'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

// Capabilities are minted only for paths returned by a main-process picker.
// They survive lock transitions so an already-started RDP transfer can finish.
function createSelectedFileSource({choosePaths, io = fs}) {
  if (typeof choosePaths !== 'function') throw new TypeError('Invalid file picker');
  let generation = 0, files = new Map();
  async function choose() {
    const revision = generation;
    const paths = await choosePaths();
    if (revision !== generation) throw new Error('Выбор файлов отменён: сессия RDP изменилась.');
    if (paths === null) return null;
    if (!Array.isArray(paths) || !paths.length || paths.some(p => typeof p !== 'string' || !path.isAbsolute(p))) throw new Error('Некорректный выбор файлов.');
    const next = [], descriptors = [];
    for (const filename of paths) {
      const stat = await io.lstat(filename);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Можно выбрать только обычные файлы.');
      const id = crypto.randomUUID();
      next.push([id, {path:filename,size:stat.size,dev:stat.dev,ino:stat.ino,mtimeMs:stat.mtimeMs}]);
      descriptors.push({id,name:path.basename(filename),size:stat.size,lastModified:Math.trunc(stat.mtimeMs)});
    }
    if (revision !== generation) throw new Error('Выбор файлов отменён: сессия RDP изменилась.');
    for (const [id,file] of next) files.set(id,file);
    return descriptors;
  }
  async function read(id,offset,size) {
    const file = files.get(id);
    if (!file || !Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < 0 || size < 0 || size > 1024*1024 || offset > file.size) throw new Error('Некорректный запрос выбранного файла.');
    const revision = generation;
    const handle = await io.open(file.path,'r');
    try {
      if (revision !== generation) throw new Error('Сессия RDP завершена.');
      const stat = await handle.stat();
      if (!stat.isFile() || stat.dev !== file.dev || stat.ino !== file.ino || stat.size !== file.size || stat.mtimeMs !== file.mtimeMs) throw new Error('Выбранный файл изменился; выберите его заново.');
      const bytes=Buffer.alloc(Math.min(size,file.size-offset));
      const {bytesRead}=await handle.read(bytes,0,bytes.length,offset);
      if (revision !== generation) throw new Error('Сессия RDP завершена.');
      return bytes.subarray(0,bytesRead);
    } finally { await handle.close(); }
  }
  function reset() { generation++; files=new Map(); }
  return {choose,read,reset};
}
module.exports={createSelectedFileSource};
