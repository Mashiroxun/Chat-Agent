// 2026-12-05 回归：本地导入的 300 文件 / 64MB 限额必须真正生效。
// 旧实现只把常量写在 module-import.js，实际 parseZip / unzipToModuleDir 都走
// zip-install 的默认 100 文件 / 32MB，300/64 是死代码。
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { parseZip, validateZipStructure } = await import('../src/zip-install.js');

/** 造一个全部为 stored（method=0）的最小 zip，条目内容都是 1 字节。 */
function makeZip(names) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const name of names) {
    const nameBytes = Buffer.from(name, 'utf8');
    const data = Buffer.from('x');
    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);         // UTF-8
    local.writeUInt16LE(0, 8);             // stored
    local.writeUInt32LE(0, 14);            // crc32（parseZip 不校验）
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    nameBytes.copy(local, 30);
    locals.push(Buffer.concat([local, data]));

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    centrals.push(central);

    offset += local.length + data.length;
  }
  const localBuf = Buffer.concat(locals);
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(names.length, 8);
  eocd.writeUInt16LE(names.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(localBuf.length, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([localBuf, centralBuf, eocd]);
}

test('parseZip / validateZipStructure：默认 100 上限，显式 300 上限可放行 101 个文件', () => {
  const names = Array.from({ length: 101 }, (_, i) => `f${i}.js`);
  const zip = makeZip(names);
  assert.throws(() => parseZip(zip), /文件数量过多/, '默认仍应限制 100');
  const entries = parseZip(zip, { maxFiles: 300, maxTotal: 64 * 1024 * 1024 });
  assert.equal(entries.length, 101);
  const validated = validateZipStructure(zip, { maxFiles: 300, maxTotal: 64 * 1024 * 1024 });
  assert.equal(validated.length, 101);
});
