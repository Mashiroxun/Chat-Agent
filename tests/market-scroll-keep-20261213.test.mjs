// 2026-12-13：市场分批渲染后，安装 / 卸载 / 草稿同步等“明确要保滚动”的重画
// 不能先只铺 40 张再把 scrollTop 写回 —— 内容高度骤降会把位置夹回顶部。
// 修复方式：renderMarketList 接受 keepScrollTop，先同步补到原视口附近再恢复。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../ui/app/16-market.js', import.meta.url), 'utf8');

test('renderMarketList 支持显式 keepScrollTop', () => {
  assert.match(src, /function renderMarketList\(kind, opts\)/);
  assert.match(src, /const requestedTop = Number\(opts && opts\.keepScrollTop\)/);
  assert.match(src, /Number\.isFinite\(requestedTop\) && requestedTop > 0/);
});

test('先把内容补到原视口附近，再写回 scrollTop', () => {
  assert.match(src, /while \(idx < list\.length[\s\S]{0,220}box\.scrollHeight < keepTop \+ box\.clientHeight \+ 120/,
    '同步补卡条件必须按 scrollHeight / clientHeight 判断');
  const fill = src.indexOf('box.scrollHeight < keepTop + box.clientHeight + 120');
  const restore = src.indexOf('box.scrollTop = keepTop', fill);
  assert.ok(fill >= 0 && restore > fill, '恢复 scrollTop 必须发生在补卡之后');
  assert.match(src, /appendRange\(idx, end\)/, '补卡复用 appendRange，保持 .mk-more 占位顺序');
});

test('所有“保滚动”调用点都传 keepScrollTop', () => {
  const guarded = src.match(/renderMarketList\(kind, \{ keepScrollTop: keepTop \}\)/g) || [];
  assert.equal(guarded.length, 5, `安装成功 / 待确认 / 安装失败 / 草稿同步 / 模块状态刷新共 5 处（实际 ${guarded.length}）`);
  assert.doesNotMatch(src, /renderMarketList\(kind\);\r?\n\s*if \(listEl\) listEl\.scrollTop = keepTop;/,
    '不能再有“先只铺 40 张、再写回 scrollTop”的旧写法');
});
