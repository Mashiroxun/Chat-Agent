// 2026-11-25 回归：打包遍历的超限预算不能"毒死"后续小文件。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { __walkFilesForTest } from '../src/bundle.js';

test('walkFiles：一个超预算文件被跳过，不应连带跳过后面还能放下的小文件', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-walk-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // 排序后 a-big 先处理；它超预算被跳过。旧实现会把 30 体积记进 total，
  // 导致后面的 z-small 也被判超限；修复后 total 仍为 0，小文件应被收下。
  fs.writeFileSync(path.join(dir, 'a-big.bin'), Buffer.alloc(30, 1));
  fs.writeFileSync(path.join(dir, 'z-small.txt'), Buffer.alloc(5, 2));
  const list = __walkFilesForTest(dir, { limit: 100, maxTotal: 25 });
  const rels = list.map((f) => f.rel);
  assert.ok(rels.includes('z-small.txt'), `小文件应被收下，实际：${rels.join(',')}`);
  assert.ok(!rels.includes('a-big.bin'), '超预算文件应被跳过');
  assert.equal(list.truncated.byTotalBytes, 1);
});
