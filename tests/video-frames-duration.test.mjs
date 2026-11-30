// video-frames —— 2026-11-18 P2 修复的回归。
//
// 随包 runtime/ 里只有 ffmpeg.exe、没有 ffprobe.exe；原实现默认只查 PATH 的
// ffprobe，绝大多数机器上探测结果为 0，抽帧时间点退回固定的 1/3/5/7 秒。
// 修复后：ffprobe 找不到时退回 `ffmpeg -i` 的 stderr 读 Duration。
//
// 用随包 ffmpeg 现场生成 1.2 秒测试视频，再故意传一个不存在的 ffprobe，
// 断言仍能读出 ~1.2 秒；不联网、不需要系统装 ffmpeg。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { probeDuration, findFfmpeg } = await import(pathToFileURL(path.join(APP, 'plugins/video-frames/frames.js')).href);

test('ffprobe 缺失时退回 ffmpeg -i 读时长', async (t) => {
  const ffmpeg = await findFfmpeg();
  if (!ffmpeg) return t.skip('没有可用的 ffmpeg（随包 runtime 与 PATH 都没有）');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-dur-'));
  const file = path.join(dir, 'clip.avi');
  const gen = spawnSync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc=duration=1.2:size=64x64:rate=10',
    '-c:v', 'mpeg4', '-y', file
  ], { encoding: 'utf8' });
  if (gen.status !== 0) return t.skip(`现场生成测试视频失败：${String(gen.stderr || '').slice(0, 120)}`);

  // 1) 显式指向不存在的 ffprobe -> 走 ffmpeg -i 兜底
  const d1 = await probeDuration(file, path.join(dir, 'ffprobe-does-not-exist.exe'));
  assert.ok(d1 > 0.9 && d1 < 1.6, `兜底时长应约 1.2s，实际 ${d1}`);

  // 2) 默认候选（随包也没有 ffprobe）-> 同样兜底
  const d2 = await probeDuration(file);
  assert.ok(d2 > 0.9 && d2 < 1.6, `默认路径时长应约 1.2s，实际 ${d2}`);

  // 3) 文件不存在 -> 两条路径都失败，返回 0（不能抛错）
  const d3 = await probeDuration(path.join(dir, 'missing.mp4'), path.join(dir, 'ffprobe-does-not-exist.exe'));
  assert.equal(d3, 0);

  fs.rmSync(dir, { recursive: true, force: true });
});
