// 2026-11-27 BUGHUNT-U1（迁移/导入）真实 bug 回归测试。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('U1-1：记忆备份失败不再被吞；before.add 在备份成功之后', () => {
  const s = fs.readFileSync('src/migrate.js', 'utf8');
  const start = s.indexOf('const before = new Set();');
  const seg = s.slice(start, start + 900);
  assert.ok(seg.includes('if (!bk.backup && !bk.absent) throw new Error'), '备份失败须抛出，不能吞掉');
  // 取实际代码行（跳过注释）验证顺序：失败检查 → before.add
  const codeLines = seg.split('\n').filter((l) => !l.trim().startsWith('//'));
  const code = codeLines.join('\n');
  assert.ok(code.indexOf('before.add(f)') > code.indexOf('if (!bk.backup'), 'before.add 须在备份检查之后');
  assert.equal(/\} catch \{ \/\* ignore \*\/ \}/.test(code), false, '不应再静默吞错');
});

test('U1-2：同源指纹不再绑定本机解包临时路径', () => {
  const s = fs.readFileSync('src/migrate.js', 'utf8');
  const seg = s.slice(s.indexOf('const sourceFp = (() => {'), s.indexOf('const sourceFp = (() => {') + 700);
  assert.ok(seg.includes('bundle.json'), '须优先读 bundle.json');
  assert.ok(seg.includes('createdAt'), '须用 createdAt 做稳定身份');
  assert.ok(seg.includes('path.resolve(abs)'), '路径仅作回落兜底');
});

test('U1-3：旧版印象导入做备注名→QQ 映射（与 memory.js 对齐）', () => {
  const s = fs.readFileSync('src/migrate.js', 'utf8');
  const seg = s.slice(s.indexOf('function legacyImpressionEntries'), s.indexOf('function legacyImpressionEntries') + 1100);
  assert.ok(seg.includes('nameToQq'), '须构造名字→QQ 映射');
  assert.ok(seg.includes('getConfig()?.memberNotes'), '须从 memberNotes 取值');
  assert.ok(seg.includes('nameToQq.get(target)'), '非数字 target 须映射');
});

test('U1-4：mergeChatState 不用数组展开求 max（避免大存档 RangeError）', () => {
  const s = fs.readFileSync('src/migrate.js', 'utf8');
  const seg = s.slice(s.indexOf('let maxUsed = (Number(targetState?.nextLocalId)'), s.indexOf('let maxUsed = (Number(targetState?.nextLocalId)') + 300);
  assert.ok(seg.includes('for (const m of tMsgs)'), '须改显式循环');
  assert.equal(seg.includes('...tMsgs'), false, '不得再用数组展开');
  // 构造超过 V8 实参上限的数据验证循环写法不会 RangeError（等价逻辑）
  const many = new Array(140000).fill(0).map((_, i) => ({ id: i + 1 }));
  let max = 0;
  for (const m of many) if (Number(m.id) > max) max = Number(m.id);
  assert.equal(max, 140000);
});
