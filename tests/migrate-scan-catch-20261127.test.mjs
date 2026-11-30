// 2026-11-27：扫描源 data 目录时，catch 不能把“权限/IO 失败”吞成“没有数据”。
//
// messages 之前已修成“只有 ENOENT 静默”，memory 这条仍是全吞 ——
// 源 memory 目录读失败时 UI 显示 0 条印象，用户以为没东西可导。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { scanSource } from '../src/migrate.js';

function tmpRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-scan-catch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('scanSource：源 memory 是文件（ENOTDIR）必须上报，不能显示 0 条', (t) => {
  const root = tmpRoot(t);
  fs.writeFileSync(path.join(root, 'memory'), 'not a directory');
  const r = scanSource(root);
  assert.equal(r.ok, false, 'IO 错误必须标记失败');
  assert.match(String(r.error || ''), /读取源 memory 目录失败/, '错误文案要指出 memory');
});

test('scanSource：源 messages 是文件（ENOTDIR）同样必须上报', (t) => {
  const root = tmpRoot(t);
  fs.writeFileSync(path.join(root, 'messages'), 'not a directory');
  const r = scanSource(root);
  assert.equal(r.ok, false);
  assert.match(String(r.error || ''), /读取源 messages 目录失败/);
});

test('scanSource：目录真的不存在（ENOENT）时仍按空数据静默', (t) => {
  const root = tmpRoot(t);
  const r = scanSource(root);
  assert.equal(r.ok, true, '全新空目录不应报错');
  assert.equal(Boolean(r.memory?.available), false);
  assert.deepEqual(r.memory?.chats || [], []);
});
