// 2026-11-27：本地表情文件的白名单路径。
//
// localStickerPath 决定“消息里的 file:/// 能不能当本地表情发出去”。
// 旧实现只做字符串 startsWith(root)，sticker-images/ 里的 symlink 指向库外时
// 会把外部文件当表情发送；现在 realpath 后再比一次。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

test('localStickerPath：库内实体放行，穿越/空文件/库外 symlink 拒绝', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-sticker-path-'));
  const prev = process.env.QQ_AGENT_DATA_DIR;
  process.env.QQ_AGENT_DATA_DIR = dataDir;
  t.after(() => {
    if (prev === undefined) delete process.env.QQ_AGENT_DATA_DIR;
    else process.env.QQ_AGENT_DATA_DIR = prev;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const { localStickerPath } = await import('../plugins/sticker/lib/manager.js');
  const imgDir = path.join(dataDir, 'sticker-images');
  fs.mkdirSync(imgDir, { recursive: true });

  const ok = path.join(imgDir, 'ok.png');
  fs.writeFileSync(ok, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  assert.equal(localStickerPath(pathToFileURL(ok).href), fs.realpathSync(ok), '库内实体放行');

  assert.equal(localStickerPath(pathToFileURL(path.join(imgDir, '..', 'outside.png')).href), null, '.. 拒绝');
  assert.equal(localStickerPath(pathToFileURL(path.join(dataDir, 'outside.png')).href), null, '库外绝对路径拒绝');
  assert.equal(localStickerPath('https://example.com/a.png'), null, '非 file:// 拒绝');

  const empty = path.join(imgDir, 'empty.png');
  fs.writeFileSync(empty, Buffer.alloc(0));
  assert.equal(localStickerPath(pathToFileURL(empty).href), null, '空文件拒绝');

  // 库内 symlink 指向库外文件
  const outside = path.join(dataDir, 'outside.png');
  fs.writeFileSync(outside, Buffer.from([1, 2, 3]));
  const link = path.join(imgDir, 'link.png');
  let linked = false;
  try {
    fs.symlinkSync(outside, link, 'file');
    linked = true;
  } catch { /* Windows 无权限时跳过 */ }
  if (linked) {
    assert.equal(localStickerPath(pathToFileURL(link).href), null, 'symlink 出界必须拒绝');
  }
});
