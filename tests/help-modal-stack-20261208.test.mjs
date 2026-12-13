// 2026-12-08：帮助弹窗叠层 / 重复 id 回归。
//
// 现象：设置页有 5 个分区，每个标题旁都有「?」。连续点不同分区的「?」，
// 每个都会 append 一个 .modal-overlay；浏览器实测点到第 5 个时页面上有
// 5 层遮罩，关掉最上面一层后下面还挡着，Esc 也只关最上面一层。
// 根因：openHelpModalShell() 没有幂等/互斥，调用方也各自直接创建。
//
// 另外技能页和插件页各有一个「?」，都写死 id="tools-help-btn"；两个视图
// 同时在 DOM 里，重复 id 会让 document.getElementById 只命中前一个。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const APP = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

test('帮助弹窗同一时间只保留一个：新的打开前先关旧的', () => {
  const src = read('ui/app/06-settings-render.js');
  assert.match(src, /let activeHelpClose = null;/, '要记录当前帮助弹窗的 close');
  assert.match(src, /if \(activeHelpClose\) \{[\s\S]{0,200}activeHelpClose\(\);[\s\S]{0,120}activeHelpClose = null;/s,
    'openHelpModalShell 要先关闭旧的帮助弹窗');
  assert.match(src, /activeHelpClose = close;/, '新弹窗创建后要登记自己的 close');
  assert.match(src, /if \(activeHelpClose === close\) activeHelpClose = null;/, '关闭时要清掉登记，避免下次误关已移除的节点');
});

test('技能 / 插件页的「?」不再共用重复 id', () => {
  const src = read('ui/app/06-settings-render.js');
  assert.equal((src.match(/id="tools-help-btn"/g) || []).length, 0, '不能再写重复的 tools-help-btn id');
  assert.equal((src.match(/data-tools-help="1"/g) || []).length, 2, '两个模块页都要用 data-tools-help 标记');
  assert.match(src, /q\('\[data-tools-help\]'\)/, '事件要按 data 属性在当前页面作用域里找按钮');
});
