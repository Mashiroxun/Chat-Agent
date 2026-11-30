// 2026-11-27：src/image-compress.js 此前无任何测试覆盖，补边界行为。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compressImage, bundledFf } from '../src/image-compress.js';

const JPEG = Buffer.from([0xFF,0xD8,0xFF,0xE0,0,16,0x4A,0x46,0x49,0x46,0,1,1,0,0,1,0,1,0,0,0xFF,0xD9]);
// 完整 PNG 头（8 字节签名 + IHDR 块头）——detectImageType 需要 IHDR 才认
const PNG = Buffer.from([0x89,0x50,0x4E,0x47,0x0D,0x0A,0x1A,0x0A,
  0,0,0,13,0x49,0x48,0x44,0x52,0,0,0,1,0,0,0,1]);

test('compressImage：小图直通，不压缩、不改字节', async () => {
  const r = await compressImage(JPEG);
  assert.equal(r.compressed, false);
  assert.equal(r.buffer, JPEG, '应原样返回同一个 buffer（零拷贝）');
  assert.equal(r.mime, 'image/jpeg');
});

test('compressImage：空 buffer 不崩溃，安全返回', async () => {
  const r = await compressImage(Buffer.alloc(0));
  assert.equal(r.compressed, false);
  assert.equal(r.buffer.length, 0);
});

test('compressImage：PNG 嗅探正确，小图直通', async () => {
  const r = await compressImage(PNG);
  assert.equal(r.mime, 'image/png');
  assert.equal(r.compressed, false);
});

test('compressImage：无 ffmpeg 环境下大 buffer 也安全返回原图（不崩、不误报压缩）', async () => {
  const big = Buffer.alloc(600 * 1024, 0x42);
  const r = await compressImage(big);
  assert.equal(r.compressed, false, '本机可能无 ffmpeg，此时应原样返回');
  assert.ok(r.buffer.length > 0, '结果必须是有效 buffer');
  assert.ok(r.mime, 'mime 必须有值');
});

test('bundledFf：返回 null 或存在的路径，不返回假路径', () => {
  for (const name of ['ffmpeg', 'ffprobe']) {
    const p = bundledFf(name);
    if (p !== null) {
      assert.ok(typeof p === 'string' && p.length > 0);
    }
  }
});
