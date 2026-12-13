// 2026-12-09：自绘下拉菜单全量检查回归。
//
// 检查中发现并修掉：
//   1. 空 <select>（0 个 option）仍能点开，弹出一个 10px 的空菜单；
//   2. 原生 <option disabled> 被渲染成普通项，能点中 / 方向键能选中；
//   3. 点菜单里的禁用项或空白处会被全局 click 当成“点外面”，菜单提前收起；
//   4. 代码异步填 options 后 head 标签不刷新，一直显示“未选择”且保持禁用外观；
//   5. 菜单贴近视口右缘时没有横向收口。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const APP = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

test('空 select：不弹菜单，标记禁用 / aria-disabled', () => {
  const src = read('ui/app/00-core.js');
  assert.match(src, /const blocked = !!sel\.disabled \|\| sel\.options\.length === 0;/,
    '空 select 要与 disabled 一样被 blocked');
  assert.match(src, /head\.addEventListener\('click', \(\) => \{\s*\/\/[^\n]*\n\s*if \(sel\.disabled \|\| !sel\.options\.length\) return;/,
    '空 select 点击必须直接返回，不能打开空菜单');
  assert.match(src, /head\.setAttribute\('aria-disabled', blocked \? 'true' : 'false'\)/,
    '空 / disabled select 要有 aria-disabled');
});

test('disabled option：灰掉、不可点、方向键跳过', () => {
  const src = read('ui/app/00-core.js');
  const css = read('ui/03-workspace.css');
  assert.ok(src.includes("(o.disabled ? ' disabled' : '')"), '渲染 option 时要带 disabled class');
  assert.ok(src.includes("aria-disabled=\"' + (o.disabled ? 'true' : 'false')"), '渲染 option 时要带 aria-disabled');
  assert.match(src, /sel\.options\[i\]\.disabled\) return;/, '点击禁用项要拒绝');
  assert.match(src, /const usable = \(idx\) => idx >= 0 && idx < n && !sel\.options\[idx\]\.disabled;/,
    '方向键要能判断可用项');
  assert.match(css, /\.sel-opt\.disabled\s*\{[^}]*opacity:\s*\.42;[^}]*cursor:\s*not-allowed;/s,
    '禁用项要有灰化样式');
});

test('菜单内点击不再被当成“点外面”提前收起', () => {
  const src = read('ui/app/00-core.js');
  assert.match(src, /if \(!e\.target\.closest\('\.sel, \.sel-menu'\)\) closeAll\(\);/,
    '全局 click 要同时排除 .sel 和 portal 出去的 .sel-menu');
  assert.match(src, /document\.addEventListener\('focusin',[\s\S]{0,220}closeAll\(\);/,
    'Tab 到别的控件 / 焦点被弹窗拉走时要收起菜单');
});

test('异步填 options 后 head 自动刷新', () => {
  const src = read('ui/app/00-core.js');
  assert.match(src, /new MutationObserver\(\(\) => \{ syncHead\(\); syncMenu\(\); \}\)/,
    '要监听 select 的选项变化并刷新标签');
  assert.match(src, /attributeFilter: \['selected', 'disabled'\]/,
    'selected / disabled 变化也要触发刷新');
});

test('菜单贴近右缘时横向收口', () => {
  const src = read('ui/app/00-core.js');
  assert.match(src, /menuLeft \+ hr\.width > window\.innerWidth - MENU_GAP/,
    '菜单超出视口右缘时要判断');
  assert.match(src, /window\.innerWidth - MENU_GAP - hr\.width/, '要向左收口而不是直接出界');
});

test('下拉具备 listbox / option 语义，展开状态可读', () => {
  const src = read('ui/app/00-core.js');
  assert.match(src, /head\.setAttribute\('aria-haspopup', 'listbox'\)/, '触发条要声明 listbox');
  assert.match(src, /head\.setAttribute\('aria-expanded', 'false'\)/, '初始 aria-expanded=false');
  assert.match(src, /menu\.setAttribute\('role', 'listbox'\)/, '菜单要有 listbox role');
  assert.match(src, /role="option" aria-selected="/, '选项要有 option role / aria-selected');
  assert.match(src, /head\.setAttribute\('aria-expanded', 'true'\)/, '展开时 aria-expanded=true');
  assert.ok((src.match(/head\.setAttribute\('aria-expanded', 'false'\)/g) || []).length >= 2,
    '初始与收起时都要把 aria-expanded 置回 false');
});
