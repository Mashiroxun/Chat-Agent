// 2026-11-25 逐行补审修复的回归测试。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const APP = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

test('widget.js 右键关菜单：同伴事件不得把刚关的菜单又打开', () => {
  const src = fs.readFileSync(path.join(APP, 'ui/app/widget.js'), 'utf8');
  // closeMenu 的右键关闭路径必须保留去重时间戳
  assert.match(src, /function closeMenu\(keepDebounce = false\)/, 'closeMenu 应支持保留去重参数');
  assert.match(src, /if \(!keepDebounce\) menuToggleAt = 0/, '只有非右键路径才清零时间戳');
  assert.match(src, /if \(menuOpen\(\)\) \{ closeMenu\(true\); return; \}/, 'toggleMenu 的关闭路径须传 true');
  // 行为模拟：一次右键触发 mousedown + contextmenu 两个监听
  let menuToggleAt = 0, open = true;
  const closeMenu = (keep) => { open = false; if (!keep) menuToggleAt = 0; };
  const toggle = () => {
    const now = Date.now();
    if (now - menuToggleAt < 300) return;
    menuToggleAt = now;
    if (open) { closeMenu(true); return; }
    open = true;
  };
  menuToggleAt = Date.now() - 500;
  toggle(); assert.equal(open, false, '第一次右键关掉菜单');
  toggle(); assert.equal(open, false, '同伴事件被去重挡住，不得重开');
});

test('check-composition 的 id 重复检查跳过停用层', () => {
  const src = fs.readFileSync(path.join(APP, 'scripts/check-composition.mjs'), 'utf8');
  const seg = src.slice(src.indexOf('const ids = new Map()'), src.indexOf('console.log(\'加载顺序'));
  assert.match(seg, /if \(layer\.manifest\.enabled === false\) continue/, '重复检查前须跳过停用层');
});
