// 2026-11-29：时钟回拨"扫尾"。
// 11-27 那一轮把核心链路的裸 `now - at < TTL` 换成了 elapsed.js，但这几处
// "用减法判是否该执行"的写法漏了：回拨后差值为负，条件恒不成立 ——
// 功能不是报错，而是安静地不再执行（最难排查的一类）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

test('成员记忆读失败探测：回拨后仍会重读，不会永久只读', () => {
  const s = src('src/memory.js');
  assert.match(s, /if \(expiredSince\(at, 15000\)\)/, '必须用未来时间戳=已过期的口径');
  assert.equal(s.includes('Date.now() - at > 15000'), false, '裸减法回拨后永不探测');
});

test('前缀缓存节流落盘：回拨后不会停止落盘', () => {
  const s = src('src/cache-warm.js');
  assert.match(s, /elapsedSince\(lastPersistedAt\) > 5 \* 60000/);
  assert.equal(s.includes('Date.now() - lastPersistedAt > 5 * 60000'), false);
});

test('ffprobe 缺失重探：回拨后不会把"最近才探过"无限延长', () => {
  const s = src('src/gif-to-video.js');
  assert.match(s, /withinWindow\(ffprobeMissingSince, 60000\)/);
  assert.equal(s.includes('Date.now() - ffprobeMissingSince < 60000'), false);
});

test('壁纸导入轮询的 30 分钟兜底超时：回拨后仍能收尾', () => {
  const s = src('src/wallpaper/core.js');
  assert.match(s, /!withinWindow\(watchStartedAt, 30 \* 60 \* 1000\)/);
  assert.equal(s.includes('Date.now() - watchStartedAt > 30 * 60 * 1000'), false);
});
