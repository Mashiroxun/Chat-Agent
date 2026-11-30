// 2026-11-28：部分会话的印象导入失败也必须报 ok:false（旧实现只在“一条都没成功”时报）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync('src/migrate.js', 'utf8');

test('部分印象导入失败时 report.memory.ok 必须是 false', () => {
  assert.match(src, /const partial = \(memSummary\.failed \|\| 0\) > 0;/);
  assert.match(src, /report\.memory = \{ ok: !partial/);
  assert.match(src, /条群友印象写入失败/);
});
