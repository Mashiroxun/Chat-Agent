// 2026-11-29：首页「更新报告」默认全部展开。
// 用户明确要求：不要「点一下才看得全」—— 最新一版的所有条目直接铺开，
// 分组只做扫读辅助（新增 / 优化 / 修复），不做截断、不再有「展开全部」按钮。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync('ui/app/14-chrome.js', 'utf8');
const css = fs.readFileSync('ui/06-stage.css', 'utf8');

const helpers = src.match(/\/\* STAGE_REPORT_HELPERS_BEGIN \*\/([\s\S]*?)\/\* STAGE_REPORT_HELPERS_END \*\//);
assert.ok(helpers, '找不到更新报告的分组纯函数');
const { stageReportGroups, stageReportClassify } = new Function(
  helpers[1] + '\nreturn { stageReportGroups: stageReportGroups, stageReportClassify: stageReportClassify };'
)();

const cl = (() => {
  const m = src.match(/var STAGE_CHANGELOG = (\[[\s\S]*?\n  \]);/);
  assert.ok(m, '找不到 STAGE_CHANGELOG 数组');
  return new Function(`return ${m[1]};`)();
})();

test('分类：新增 → 新增组；修复 / 修掉 / 安全 → 修复组；其余 → 优化组', () => {
  assert.equal(stageReportClassify('新增 技能页搜索框'), 'add');
  assert.equal(stageReportClassify('修复 存档写不进去'), 'fix');
  assert.equal(stageReportClassify('修掉 重复回复'), 'fix');
  assert.equal(stageReportClassify('安全 插件面板不再拿令牌'), 'fix');
  assert.equal(stageReportClassify('优化 取图提示'), 'opt');
});

test('分组不截断：所有条目一条不少，组内保持源顺序（最新在前）', () => {
  const items = cl[0].items;
  const groups = stageReportGroups(items);
  assert.equal(groups.reduce((s, g) => s + g.items.length, 0), items.length, '分组后总数必须等于原文条数');
  for (const g of groups) {
    const all = items.filter((t) => stageReportClassify(t) === g.id);
    assert.deepEqual(g.items, all, `${g.label} 组必须完整且保持源顺序`);
  }
});

test('渲染：最新版 body 不折叠，没有截断行和「展开全部」按钮', () => {
  // 最新版（k === 0）不参与旧版本的折叠逻辑
  assert.match(src, /var foldable = k > 0;/);
  // 截断相关实现必须全部清掉，避免死代码复活
  assert.equal(/PER_GROUP/.test(src), false, '不应再有每组截断');
  assert.equal(/stageReportShowAll/.test(src), false, '不应再有「展开全部」展开态');
  assert.equal(/sr-more/.test(src), false, '不应再有展开按钮 / 省略行');
  assert.match(src, /var grouped = stageReportGroups\(r\.items\);/);
  assert.equal(css.includes('.sr-more'), false, '样式里不应残留展开按钮');
});

test('旧版本仍可折叠查看，但默认只有最新版展开', () => {
  assert.match(src, /sr-vh--toggle/);
  // 2026-12-12：历史版本改为懒渲染（首次展开才注入 1400+ 节点，消除切回会话页的卡顿），
  // sr-history details 仍在，只多了 data-lazy-history 标记。
  assert.match(src, /<details class="sr-history" data-lazy-history="1">/);
  assert.match(src, /pendingHistoryHtml/, '历史内容要暂存待展开时注入');
  assert.match(src, /insertAdjacentHTML\('beforeend', pendingHistoryHtml\)/, '展开时才注入节点');
});
