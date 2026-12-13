// 2026-12-09：首开用量页骨架闪屏 / 空下拉框样式回归。
//
// 1) 用量页首开无缓存时先 innerHTML 骨架，再在同一两帧内换成正式页；
//    本地接口实测 17ms 返回，骨架只亮 17ms，视觉上是一次灰白闪屏。
//    现在骨架延后 90ms，接口快就完全不画；慢加载仍显示占位。
// 2) 桌宠「屏幕陪伴」里没有可选项的 .sel-head 只有空 label，高度 28px；
//    有值的 select 是 35px，并排看像坏了两条。空 label 统一显示「未选择」。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const APP = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

test('用量页骨架延后 90ms，快接口不再闪一帧骨架', () => {
  const src = read('ui/app/04-archive-usage.js');
  assert.match(src, /let usageSkeletonTimer = 0;/, '要有骨架延时定时器');
  assert.match(src, /usageSkeletonTimer = setTimeout\(function \(\) \{[\s\S]{0,500}\}, 90\);/,
    '首开无缓存时骨架要延后 90ms');
  assert.match(src, /if \(usageSkeletonTimer\) \{ clearTimeout\(usageSkeletonTimer\); usageSkeletonTimer = 0; \}/,
    '请求成功/失败/新加载开始时要清掉定时器');
  assert.match(src, /token !== usageLoadToken \|\| state\.tab !== 'usage' \|\| usageRange !== range/,
    '定时器触发时要再次确认页面/范围/代次，避免切走后补画骨架');
});

test('空下拉框显示「未选择」且与有值状态同高', () => {
  const css = read('ui/03-workspace.css');
  assert.match(css, /\.sel-head \.sel-label:empty::before\s*\{[^}]*content:\s*'未选择';/s,
    '空 sel-label 要有「未选择」占位');
  assert.match(css, /\.sel-head \.sel-label:empty::before\s*\{[^}]*color:\s*var\(--faint\);/s,
    '占位要使用弱化色，不能像已选值');
});

test('卡片圆角 / 筛选 chip 与全站统一', () => {
  const usage = read('ui/04-usage.css');
  const shell = read('ui/02-shell.css');
  assert.doesNotMatch(usage, /border-radius:\s*14px/, '用量页卡片圆角应统一为 10px，不再保留 14px');
  const hero = [...usage.matchAll(/\.usage-hero \{[\s\S]*?\n\}/g)]
    .map((m) => m[0]).find((b) => /grid-template-areas/.test(b)) || '';
  assert.ok(hero, '找不到 .usage-hero 主规则');
  assert.match(hero, /border-radius:\s*(?:10px|var\(--radius-card\));/, '用量 Hero 用 10px 圆角（2026-12-10 起走 --radius-card）');
  const chip = shell.match(/\.filter-chip \{[\s\S]*?\n\}/)?.[0] || '';
  assert.ok(chip, '找不到 .filter-chip 规则');
  assert.match(chip, /height:\s*26px;/, '大页筛选 chip 与 .mod-flt 统一为 26px');
  assert.match(chip, /font-size:\s*11\.5px;/, '筛选 chip 字号统一为 11.5px');
  assert.match(chip, /padding:\s*0 10px;/, '筛选 chip 左右内边距统一为 10px');
});
