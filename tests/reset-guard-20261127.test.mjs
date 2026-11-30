// 2026-11-27：重置数据的目录安全闸。
//
// 旧判据 `basename.startsWith('data')` 会把 `D:\database` 这类无关目录当成
// 数据目录；QQ_AGENT_DATA_DIR 误设时点一次“重置数据”就会把它清空。
// 这里锁死新判据：只有 config.json / 目录名恰为 data / 已知数据子目录才放行。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { looksLikeDataDir } from '../src/routes/bundle.js';

function tmpRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-reset-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('reset 安全闸：database 这类“以 data 开头”的无关目录必须拒绝', (t) => {
  const root = tmpRoot(t);
  const dir = path.join(root, 'database');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'important.txt'), '不要删');
  assert.equal(looksLikeDataDir(dir), false);
});

test('reset 安全闸：空目录 / 根目录 / 不存在路径都拒绝', (t) => {
  const root = tmpRoot(t);
  const empty = path.join(root, 'data-old');
  fs.mkdirSync(empty);
  assert.equal(looksLikeDataDir(empty), false);
  assert.equal(looksLikeDataDir(path.parse(root).root), false);
  assert.equal(looksLikeDataDir(path.join(root, 'nope')), false);
});

test('reset 安全闸：config.json / 恰为 data / 已知数据子目录放行', (t) => {
  const root = tmpRoot(t);

  const withConfig = path.join(root, 'my-agent-data');
  fs.mkdirSync(withConfig);
  fs.writeFileSync(path.join(withConfig, 'config.json'), '{}');
  assert.equal(looksLikeDataDir(withConfig), true, '有 config.json 就是数据目录');

  const plainData = path.join(root, 'data');
  fs.mkdirSync(plainData);
  assert.equal(looksLikeDataDir(plainData), true, '默认目录名 data 放行');

  const withSessions = path.join(root, 'data-2026');
  fs.mkdirSync(path.join(withSessions, 'sessions'), { recursive: true });
  assert.equal(looksLikeDataDir(withSessions), true, '有 sessions/ 的旧目录放行');
});
