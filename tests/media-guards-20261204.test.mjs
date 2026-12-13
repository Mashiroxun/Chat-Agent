// 2026-12-04 媒体链路回归：
//   ① 并发首次探测 ffmpeg 不能把"探测中"当"没有"
//   ② 小字节大像素图不能跳过 maxDim 缩放
//   ③ 注册表 PATH 的 %ProgramFiles(x86)% 展开
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const { imageDimensionsFromHeader, bundledFf } = await import('../src/image-compress.js');
const { expandRegistryPath } = await import('../src/wallpaper/lib/deps.js');
const { ensureFf } = await import('../src/video-reader.js');

function pngHeader(width, height) {
  const b = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

test('文件头尺寸：PNG / GIF / JPEG / WebP 都能读', () => {
  assert.deepEqual(imageDimensionsFromHeader(pngHeader(2000, 1200)), { width: 2000, height: 1200 });

  const gif = Buffer.alloc(20);
  gif.write('GIF89a', 0, 'ascii');
  gif.writeUInt16LE(777, 6);
  gif.writeUInt16LE(555, 8);
  assert.deepEqual(imageDimensionsFromHeader(gif), { width: 777, height: 555 });

  // JPEG: SOI + APP0(len 2) + SOF0(len 17, h/w)
  const jpeg = Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x02,
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20, 0x03, 0x01, 0x11, 0x00, 0x00
  ]);
  assert.deepEqual(imageDimensionsFromHeader(jpeg), { width: 800, height: 600 });

  const webp = Buffer.alloc(30);
  webp.write('RIFF', 0, 'ascii');
  webp.write('WEBP', 8, 'ascii');
  webp.write('VP8X', 12, 'ascii');
  const w = 1999, h = 999;
  webp.writeUIntLE(w - 1, 24, 3);
  webp.writeUIntLE(h - 1, 27, 3);
  assert.deepEqual(imageDimensionsFromHeader(webp), { width: w, height: h });
});

test('compressImage 的小字节快路径必须先看尺寸（源码契约）', () => {
  const src = fs.readFileSync(new URL('../src/image-compress.js', import.meta.url), 'utf8');
  const seg = src.slice(src.indexOf('export async function compressImage'), src.indexOf('export async function compressImage') + 900);
  assert.match(seg, /imageDimensionsFromHeader\(buffer\)/, '快路径必须读文件头尺寸');
  assert.match(seg, /dim\.width <= maxDim && dim\.height <= maxDim/, '只有尺寸也达标才允许跳过');
});

test('注册表 PATH：%ProgramFiles% 与 %ProgramFiles(x86)% 分别展开', () => {
  const env = {
    'ProgramFiles': 'D:\\PF',
    'ProgramFiles(x86)': 'D:\\PF86',
    'ProgramW6432': 'D:\\PF64',
    'SystemRoot': 'D:\\Win'
  };
  assert.equal(expandRegistryPath('%ProgramFiles%\\ffmpeg\\bin', env), 'D:\\PF\\ffmpeg\\bin');
  assert.equal(expandRegistryPath('%ProgramFiles(x86)%\\ffmpeg\\bin', env), 'D:\\PF86\\ffmpeg\\bin');
  assert.equal(expandRegistryPath('%ProgramW6432%\\x', env), 'D:\\PF64\\x');
  assert.equal(expandRegistryPath('%SystemRoot%\\x', env), 'D:\\Win\\x');
});

test('并发首次探测：两个 ensureFf 必须拿到同一份结果（没有随包则跳过）', async (t) => {
  if (!bundledFf('ffmpeg')) { t.skip('本机/CI 没有随包 ffmpeg'); return; }
  const [a, b] = await Promise.all([ensureFf(), ensureFf()]);
  assert.ok(a.ffmpeg, '第一次探测应找到 ffmpeg');
  assert.equal(b.ffmpeg, a.ffmpeg, '第二个并发调用不能拿到 null');
  assert.equal(b.ffprobe, a.ffprobe);
});

test('三个探测模块都用 in-flight promise 共享结果', () => {
  for (const rel of ['src/image-compress.js', 'src/gif-to-video.js', 'src/video-reader.js']) {
    const src = fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
    assert.match(src, /_probePromise|_ffProbePromise/, `${rel} 缺少在途探测 promise`);
  }
});
