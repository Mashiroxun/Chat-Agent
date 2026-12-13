// 2026-11-27 收尾：老代码补审后剩下的几处“非短暂计时”裸时间差。
//
// 这几处不是动画帧/节流，而是真的 TTL / 刷新间隔；时间戳落在未来时负差值
// 恒小于窗口，会让缓存/价格表一直“新鲜”。统一改成 elapsed.js 的判据。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('archive：解析缓存 TTL 用 withinWindow（未来时间戳判失效）', () => {
  const s = read('plugins/mem-layered/lib/archive.js');
  assert.match(s, /withinWindow\(hit\.at, ARCHIVE_CACHE_TTL_MS\)/);
  assert.doesNotMatch(s, /Date\.now\(\) - hit\.at < ARCHIVE_CACHE_TTL_MS/);
});

test('price-feed：刷新间隔用 withinWindow（未来 fetchedAt 不阻塞重拉）', () => {
  const s = read('src/price-feed.js');
  assert.match(s, /withinWindow\(status\.fetchedAt \|\| 0, SUCCESS_INTERVAL_MS\)/);
  assert.match(s, /withinWindow\(status\.fetchedAt \|\| 0, FAILURE_RETRY_MS\)/);
  assert.doesNotMatch(s, /const age = Date\.now\(\) - \(status\.fetchedAt \|\| 0\)/);
});

test('video-frames：帧文件名带随机段，避免并发同毫秒撞名', () => {
  const line = read('plugins/video-frames/frames.js')
    .split('\n')
    .find((l) => l.includes('frame_${Date.now()'));
  assert.ok(line, '抽帧文件名仍在');
  assert.match(line, /Math\.random\(\)/, '帧文件名必须带随机段');
});

test('video-reader：同 URL 并发下载合并 + .part 唯一 + rename 竞争兜底', () => {
  const s = read('src/video-reader.js');
  assert.match(s, /this\._downloads = new Map\(\)/);
  assert.match(s, /if \(inflight\) return inflight/);
  assert.match(s, /crypto\.randomBytes\(4\)\.toString\('hex'\)/);
  assert.match(s, /目标有效就算成功/);
});

test('app：401 令牌轮换/自动读取冷却用 withinWindow', () => {
  const s = read('src/app.js');
  assert.match(s, /withinWindow\(lastAuthRotateAt, 60_000\)/);
  assert.match(s, /!withinWindow\(lastAutoFillAt, 30000\)/);
  assert.doesNotMatch(s, /Date\.now\(\) - lastAuthRotateAt < 60_000/);
  assert.doesNotMatch(s, /Date\.now\(\) - lastAutoFillAt > 30000/);
});

test('G6 #7 random-image/downloader：镜像/代理/发图冷却用 elapsed', () => {
  const s = read('skills/random-image/downloader.js');
  assert.match(s, /expiredSince\(at, PXIMG_BAD_TTL_MS\)/);
  assert.match(s, /!expiredSince\(downAt, PROXY_DOWN_COOLDOWN_MS\)/);
  assert.match(s, /withinWindow\(this\.lastSendAt, ms\)/);
  // 2026-12-06：并发占位改为按 chatKey 分桶（默认 cooldownMs=0 时也必须生效），
  // 判据仍用 withinWindow，避免未来时间戳把某个会话永久锁死。
  assert.match(s, /this\.inFlight\.has\(key\)/);
  assert.match(s, /withinWindow\(at, INFLIGHT_TTL_MS, now\)/);
  assert.doesNotMatch(s, /downUntil > Date\.now\(\)/);
});

test('G6 #8 random-image/pixiv：搜索缓存用 withinWindow', () => {
  const s = read('skills/random-image/pixiv.js');
  assert.match(s, /withinWindow\(cached\.at, SEARCH_CACHE_TTL_MS\)/);
  assert.match(s, /withinWindow\(cached0\.ts, BOORU_SEARCH_CACHE_TTL\)/);
  assert.doesNotMatch(s, /expiresAt/);
});
