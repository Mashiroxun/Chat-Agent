// 技能/插件卡高度回归（2026-11-26）。
// 用户反馈「内容显示不全」：简介原来固定 2 行（2 行截断），卡片看着憋。
// 现在固定 3 行 + 4.5em 占位 —— 既能多显示一行，又保持所有卡等高。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const APP = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

test('卡片简介：三行截断 + 4.5em 等高占位；目录仍单行省略', () => {
  const css = read('ui/04-usage.css');
  const desc = css.match(/\.mcard-desc \{[\s\S]*?\n\}/)?.[0] || '';
  assert.ok(desc, '找不到 .mcard-desc 规则');
  assert.match(desc, /-webkit-line-clamp: 3;/, '简介应显示三行');
  assert.match(desc, /min-height: 4\.5em;/, '三行 clamp 需要 4.5em 占位才能保持卡片等高');
  const dir = css.match(/\.mcard-dir \{[\s\S]*?\n\}/)?.[0] || '';
  assert.ok(dir, '找不到 .mcard-dir 规则');
  assert.match(dir, /white-space: nowrap;/, '目录仍单行省略，避免把卡片撑高');
});
