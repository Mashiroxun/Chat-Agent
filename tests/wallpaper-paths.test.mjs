// 2026-11-27：壁纸清单相对路径的 containment 闸。
//
// 这个函数决定第三方 project.json 里的 preview/file 能不能读。此前只做
// path.relative，symlink/junction 指向库外时会被放行（theme.js 每 8 秒把
// preview 复制进 data/ui/bg-*.jpg）。现在要求 realpath 后仍在库内。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { safeJoinInside } from '../src/wallpaper/lib/paths.js';

function tmpRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-wallpaper-path-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('safeJoinInside：库内相对路径放行，穿越/绝对路径拒绝', (t) => {
  const root = tmpRoot(t);
  const lib = path.join(root, 'wallpaper-lib');
  fs.mkdirSync(lib);
  const inside = path.join(lib, 'preview.jpg');
  fs.writeFileSync(inside, 'x');

  assert.equal(safeJoinInside(lib, 'preview.jpg'), fs.realpathSync(inside), '库内文件放行');
  assert.equal(safeJoinInside(lib, '../outside.jpg'), '', '.. 拒绝');
  assert.equal(safeJoinInside(lib, 'a/../../outside.jpg'), '', '多级 .. 拒绝');
  assert.equal(safeJoinInside(lib, path.join(root, 'outside.jpg')), '', '绝对路径拒绝');
  assert.equal(safeJoinInside(lib, 'C:\\Windows\\win.ini'), '', '盘符路径拒绝');
  assert.equal(safeJoinInside(lib, ''), '', '空串拒绝');
  assert.equal(safeJoinInside(lib, 'missing.jpg'), path.join(lib, 'missing.jpg'), '不存在的文件保留词法路径（调用方查存在性）');
});

test('safeJoinInside：库内 symlink 指向库外时拒绝', (t) => {
  const root = tmpRoot(t);
  const lib = path.join(root, 'wallpaper-lib');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(lib);
  fs.mkdirSync(outside);
  const target = path.join(outside, 'secret.jpg');
  fs.writeFileSync(target, 'secret');

  // Windows 上文件 symlink 可能「调用成功但没落盘」；junction（目录链接）不需要管理员权限，
  // 能稳定复现「库内链接指向库外」这一场景，因此优先用它。
  const escape = path.join(lib, 'escape');
  let kind = '';
  try {
    fs.symlinkSync(outside, escape, 'junction');
    if (fs.lstatSync(escape).isSymbolicLink()) kind = 'junction';
  } catch { /* 非 Windows / 不支持 junction，回退到文件 symlink */ }

  if (!kind) {
    // 清理可能残留的半成品链接，再回退到 POSIX/普通文件 symlink。
    try { fs.rmSync(escape, { recursive: true, force: true }); } catch { /* 无需处理 */ }
    const fileLink = path.join(escape, 'secret.jpg');
    try {
      fs.mkdirSync(escape, { recursive: true });
      fs.symlinkSync(target, fileLink, 'file');
      // 只信任真正落盘的链接，避免 symlinkSync 假成功造成误报或漏测。
      if (fs.lstatSync(fileLink).isSymbolicLink()) kind = 'file symlink';
    } catch { /* 环境不支持任何链接 */ }
  }
  if (!kind) {
    t.skip('当前环境无法落盘 symlink/junction，跳过逃逸检查');
    return;
  }

  assert.equal(safeJoinInside(lib, 'escape/secret.jpg'), '', `${kind} 逃逸必须拒绝`);
});
