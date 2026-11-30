// 2026-11-27：消息来源本地路径白名单（src/media-path.js）的安全边界。
//
// 这个函数决定“消息段里写的 file/path 能不能读”，此前 53% 覆盖，关键拒绝
// 分支（穿越、文件名不合规、目录/空文件、symlink 出界）没有行为测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

test('media-path：只放行缓存目录内、命名合规、非空的普通文件', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-media-path-'));
  const prev = process.env.QQ_AGENT_DATA_DIR;
  process.env.QQ_AGENT_DATA_DIR = dataDir;
  t.after(() => {
    if (prev === undefined) delete process.env.QQ_AGENT_DATA_DIR;
    else process.env.QQ_AGENT_DATA_DIR = prev;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const { resolveCachedMediaPath } = await import('../src/media-path.js');
  const imageDir = path.join(dataDir, 'image-cache');
  const videoDir = path.join(dataDir, 'video-cache');
  fs.mkdirSync(imageDir, { recursive: true });
  fs.mkdirSync(videoDir, { recursive: true });

  const goodImage = path.join(imageDir, 'abcdef12.jpg');
  fs.writeFileSync(goodImage, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  const goodVideo = path.join(videoDir, 'v_0123456789abcdef.mp4');
  fs.writeFileSync(goodVideo, Buffer.from([0, 0, 0, 0]));

  // 正常路径 / file:// URL
  assert.equal(resolveCachedMediaPath(goodImage, { kind: 'image' }).ok, true, '缓存内合规图片应放行');
  assert.equal(resolveCachedMediaPath(pathToFileURL(goodImage).href, { kind: 'image' }).ok, true, 'file:// URL 应放行');
  assert.equal(resolveCachedMediaPath(goodVideo, { kind: 'video' }).ok, true, '缓存内合规视频应放行');

  // 路径穿越 / 目录外 / 文件名不合规
  assert.equal(resolveCachedMediaPath(path.join(imageDir, '..', 'outside.jpg'), { kind: 'image' }).ok, false, '.. 穿越拒绝');
  const outside = path.join(dataDir, 'abcdef12.jpg');
  fs.writeFileSync(outside, Buffer.from([1, 2, 3]));
  assert.equal(resolveCachedMediaPath(outside, { kind: 'image' }).ok, false, '缓存目录外拒绝');
  const wrongExt = path.join(imageDir, 'abcdef12.txt');
  fs.writeFileSync(wrongExt, Buffer.from([1]));
  assert.equal(resolveCachedMediaPath(wrongExt, { kind: 'image' }).ok, false, '扩展名不合规拒绝');
  assert.equal(resolveCachedMediaPath(goodImage, { kind: 'video' }).ok, false, '图片不能当视频读');
  assert.equal(resolveCachedMediaPath(goodVideo, { kind: 'image' }).ok, false, '视频不能当图片读');

  // 目录 / 空文件
  fs.mkdirSync(path.join(imageDir, 'deadbeef.jpg'));
  assert.equal(resolveCachedMediaPath(path.join(imageDir, 'deadbeef.jpg'), { kind: 'image' }).ok, false, '目录拒绝');
  const empty = path.join(imageDir, 'abcdef13.jpg');
  fs.writeFileSync(empty, Buffer.alloc(0));
  assert.equal(resolveCachedMediaPath(empty, { kind: 'image' }).ok, false, '空文件拒绝');

  // symlink 指向缓存目录外：realpath 后必须拒绝（Windows 没权限时跳过）
  const outsideDir = path.join(dataDir, 'outside');
  fs.mkdirSync(outsideDir);
  const outsideTarget = path.join(outsideDir, 'fedcba98.jpg');
  fs.writeFileSync(outsideTarget, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  const link = path.join(imageDir, 'fedcba98.jpg');
  let linked = false;
  try {
    fs.symlinkSync(outsideTarget, link, 'file');
    linked = true;
  } catch { /* Windows 未开开发者模式/无权限时跳过 symlink 分支 */ }
  if (linked) {
    assert.equal(resolveCachedMediaPath(link, { kind: 'image' }).ok, false, 'symlink 出界拒绝');
  }
});

test('routes/sessions 不能把 resolveCachedMediaPath 的返回对象当路径', () => {
  const src = fs.readFileSync('src/routes/sessions.js', 'utf8');
  assert.match(src, /if \(cached\.ok\) dataUrl = await fileToDataUrl\(cached\.path\)/);
  assert.doesNotMatch(src, /fileToDataUrl\(cached\)/);
});

test('telemetry：安装 ID 写盘失败时要有 logger，不能 ReferenceError', () => {
  const src = fs.readFileSync('src/telemetry.js', 'utf8');
  assert.match(src, /import \{ logger \} from '\.\/logger\.js'/);
  assert.match(src, /logger\.warn\('telemetry', `安装 ID 落盘失败/);
});

test('config：坏配置备份失败时必须暂停写盘，不能用默认值覆盖', () => {
  const src = fs.readFileSync('src/config.js', 'utf8');
  assert.match(src, /CORRUPT_BACKUP_FAILED/);
  assert.match(src, /本次会话已暂停写配置/);
});
