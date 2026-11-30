// 2026-11-25 补测：大视频壁纸的内容指纹不再整份读入内存。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { computeHash } from '../src/wallpaper/lib/sceneimport.js';

test('computeHash：>16MB 文件用头/中/尾采样，三段变化都会改变指纹', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scene-hash-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'big.mp4');
  const size = 20 * 1024 * 1024;
  fs.writeFileSync(file, '');
  fs.truncateSync(file, size);   // 稀疏文件，避免真写 20MB

  const h1 = computeHash(file, { kind: 'video' });
  const writeAt = (offset, byte) => {
    const fd = fs.openSync(file, 'r+');
    try { fs.writeSync(fd, Buffer.from([byte]), 0, 1, offset); } finally { fs.closeSync(fd); }
  };

  writeAt(0, 0x7f);                 // 头部采样区
  const h2 = computeHash(file, { kind: 'video' });
  assert.notEqual(h1, h2, '头部变化必须改变指纹');

  writeAt(size - 1, 0x7e);          // 尾部采样区
  const h3 = computeHash(file, { kind: 'video' });
  assert.notEqual(h2, h3, '尾部变化必须改变指纹');

  writeAt(Math.floor(size / 2), 0x7d);   // 中间采样区
  const h4 = computeHash(file, { kind: 'video' });
  assert.notEqual(h3, h4, '中段变化也必须改变指纹（只有首尾时中段替换会命中旧缓存）');
});
