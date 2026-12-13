// 2026-12-12：盘点出的 3 条低风险加固回归网
// #1 providers timeoutMs 上限 / #2 sessions userIds 截断 / #9 reply-rescue 多行列表正则
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('#1 providers timeoutMs 有上限，不再只钳下限', () => {
  const src = read('src/routes/providers.js');
  const hits = src.match(/timeoutMs(?::| =) Math\.min\(120000, Math\.max\(5000/g) || [];
  assert.ok(hits.length >= 2, `新增/编辑两处都要加上限（实际 ${hits.length} 处）`);
  assert.doesNotMatch(src, /timeoutMs = Math\.max\(5000,/, '不能再有只钳下限的写法');
});

test('#2 sessions userIds 与 verify 一致截断到 30 条', () => {
  const src = read('src/routes/sessions.js');
  const line = src.split(/\r?\n/).find((l) => l.includes('userIds = arr.map'));
  assert.ok(line, '找不到 userIds 构造行');
  assert.match(line, /\.slice\(0, 30\)/, '必须截断条数');
});

test('#9 reply-rescue 列表正则带 m 标志，能拦多行第二行的列表标记', () => {
  const src = read('src/reply-rescue.js');
  assert.match(src, /\^\\s\*\[-\*\]\\s\|\^\\s\*\\d\+\[\.、\]\/m/, '正则必须带 m 标志');
  // 行为验证：两行正文、第二行是编号列表 → 必须拒绝
  const re = /^\s*[-*]\s|^\s*\d+[.、]/m;
  assert.ok(re.test('好的\n1. 备选方案'), '第二行的编号列表要被拦住');
  assert.ok(re.test('好的\n- 备选方案'), '第二行的横线列表要被拦住');
  assert.equal(re.test('好的，就这么回'), false, '正常两行外的文本不应误伤');
});
