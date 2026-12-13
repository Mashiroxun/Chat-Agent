// 2026-12-05 回归：手动清空图片缓存只删缓存图片，不动索引/其它数据。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-image-clear-'));
process.env.QQ_AGENT_DATA_DIR = TMP;
const { cacheLocalImage, cacheStats, clearImageCache } = await import('../src/image-cache.js');

after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

// 1x1 透明 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

test('clearImageCache：删除缓存图片并清空索引，保留缓存目录本身', () => {
  const srcDir = path.join(TMP, 'src');
  fs.mkdirSync(srcDir, { recursive: true });
  const src = path.join(srcDir, 'a.png');
  fs.writeFileSync(src, PNG);
  const saved = cacheLocalImage('group:1', '100', 0, src, 'image/png');
  assert.equal(saved.ok, true, saved.error || '应成功收下图片');
  assert.equal(cacheStats().count, 1);

  const dir = path.join(TMP, 'image-cache');
  assert.ok(fs.readdirSync(dir).some((f) => f.endsWith('.png')), '缓存目录里应有图片');

  const r = clearImageCache();
  assert.ok(r.removed >= 1, '至少删掉 1 张');
  assert.equal(cacheStats().count, 0, '索引应清空');
  assert.equal(fs.readdirSync(dir).filter((f) => /\.(?:png|jpe?g|gif|webp|bmp|avif)$/i.test(f)).length, 0, '缓存图片应删光');
  assert.equal(fs.existsSync(path.join(dir, 'index.json')), true, '索引文件保留，内容应为空');
  assert.equal(fs.existsSync(src), true, '源文件不能动');
});
