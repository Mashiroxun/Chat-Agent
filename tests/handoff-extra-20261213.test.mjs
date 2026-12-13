// 2026-12-13：6.3a 复测补充的 K2/E2 回归。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

test('K2：任意层嵌套括号 + 一元负号 + 幂运算', async () => {
  const { register } = await import('../skills/calculator/index.js');
  const tools = {};
  register({ registerTool: (t) => { tools[t.id] = t; } });
  const cases = [
    ['-sqrt((16))^2', -16],
    ['-sqrt(((16)))^2', -16],
    ['-2^2', -4],
    ['4/-2^2', -1],
    ['4%-2^2', 0],
    ['(-2)^2', 4],
    ['3*-2^2', -12],
    ['-(2)^2', -4],
    ['2^-3', 0.125]
  ];
  for (const [expression, expected] of cases) {
    const r = await tools.calculate.execute({}, { expression });
    assert.equal(r.isError === true, false, `${expression} 不应报错：${r.content}`);
    assert.equal(JSON.parse(r.content).result, expected, expression);
  }
});

test('S1：短月份没有 29/30/31 号时跳到下一个有该日的月份，不压到月末', async () => {
  const { parseWhen } = await import('../skills/schedule/index.js');
  const now = new Date(2027, 1, 1, 12, 0).getTime();   // 2027-02-01
  const cases = [
    ['每月31号9点', '2027-03-31'],
    ['每月30号9点', '2027-03-30'],
    ['每月29号9点', '2027-03-29'],
    ['每月28号9点', '2027-02-28']
  ];
  for (const [q, day] of cases) {
    const r = parseWhen(q, { now });
    assert.equal(r.ok, true, `${q} 应可安排：${r.error || ''}`);
    const d = new Date(r.at);
    const text = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    assert.equal(text, day, q);
  }
  const leap = parseWhen('每月29号9点', { now: new Date(2028, 1, 1, 12, 0).getTime() });
  assert.equal(new Date(leap.at).getDate(), 29, '闰年 2 月应正常落在 29 号');
});

test('E2：墓碑命中继承探针可确定淘汰并复现成功', () => {
  const probe = path.resolve('plugins/mem-layered/tools/repro-gist-hits.mjs');
  const out = execFileSync(process.execPath, [probe], { encoding: 'utf8', cwd: process.cwd() });
  assert.match(out, /淘汰:\s*\[\s*'day_group_888_/, '必须真的淘汰出块');
  assert.match(out, /墓碑数:\s*1/, '必须留下墓碑');
  assert.match(out, /✅ hits 正确继承/, '复活后 hits 不应回退');
});
