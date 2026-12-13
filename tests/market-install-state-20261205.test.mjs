// 2026-12-05 回归：市场页的"已装状态"对齐（复查市场 → 锻造台自动适配链路时发现）。
//
// 现象：市场「安装」→ 锻造台确认安装之后回到市场，刚装好的那张卡仍显示「安装」。
//   再点一次 = 重新下载 + 再跑一轮模型适配 + 装成 xxx_1 副本（落地是"同名递增、绝不覆盖"）。
// 根因：卡片靠 state.skills 判"装没装"（marketInstalledKind）。锻造台安装成功
//   （13-doctor.js runForgeInstall）只刷锻造台状态，不刷这份列表；而市场页进页时的
//   ensureModuleState 见 state.skills 非空就**直接返回、一个请求都不发**。
// 修复：进市场页每次都后台对齐一次 /api/skills，**只有已装集合真的变了才重画**
//   （已上屏则只重画列表区，保住滚动位置与搜索框）。
// 这里把 16-market.js 里**真实的**列表渲染、已装判定、ensureModuleState 与 switchTab
// 包装放进 vm 跑，只打桩 api / DOM 容器 —— 既能断言"什么时候重画、重画哪一块"，
// 也能直接看那张卡最后画出来是「安装」还是「已安装 / 管理」。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(APP, 'ui/app/16-market.js'), 'utf8');
const slice = (from, to) => {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `找不到起点：${from}`);
  const b = src.indexOf(to, a);
  assert.ok(b > a, `找不到终点：${to}`);
  return src.slice(a, b);
};
// 从草稿缓存声明起，到 renderMarketList 结束：草稿匹配 / 纯工具 / 已装判定 /
// marketVisible / renderMarketShell / renderMarketList 都是真实实现。
const LIST_SRC = slice('let forgeDrafts = [];', 'function bindMarketShell(kind) {');
const HOOK_SRC = slice('(function hookMarketSwitch() {', '// 显式挂 window');

const flush = () => new Promise((r) => setImmediate(() => setImmediate(r)));

/** 搭一个最小渲染进程：state.skills 是"进页那一刻"的旧值，serverSkills() 是后端的现状。 */
function makeEnv({ stale, server }) {
  const calls = { shell: [], list: [], api: 0 };
  const fakeBox = () => ({ scrollTop: 0, dataset: {}, innerHTML: '', addEventListener() {} });
  const boxes = { '#mk-list-skill': fakeBox(), '#mk-list-plugin': fakeBox() };
  const mkSt = () => ({
    loaded: true, loading: false, rendered: false, all: [], error: '',
    q: '', cat: 'all', status: 'approved', sort: 'downloads', categories: {}
  });
  const ctx = {
    state: { skills: stale, skillsSummary: {} },
    api: async (url) => {
      calls.api += 1;
      assert.equal(url, '/api/skills', '对齐已装列表只该打 /api/skills');
      return { skills: server(), summary: { total: server().length } };
    },
    loadSkillsStatus: async () => { throw new Error('接口形状正常时不该走兜底'); },
    loadMarket: () => {},
    MARKET_KINDS: { skill: {}, plugin: {} },
    marketState: { skill: mkSt(), plugin: mkSt() },
    esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    bindMarketList: () => {},
    document: { querySelector: (sel) => boxes[sel] || null },
    window: { switchTab: () => 'switched' },
    console
  };
  vm.createContext(ctx);
  vm.runInContext(LIST_SRC + '\n' + HOOK_SRC, ctx, { filename: '16-market.js (摘取)' });
  // 外壳重建只记账（真实现要整页 DOM）；列表重画：记账 + 跑**真实实现**，写进上面的假列表容器。
  // 包装挂在全局对象上 —— switchTab 包装与 syncMarketDrafts 都是按全局名调用的，照样经过这里。
  const realList = ctx.renderMarketList;
  ctx.renderMarketShell = (kind) => calls.shell.push(kind);
  ctx.renderMarketList = (kind) => { calls.list.push(kind); return realList(kind); };
  return { ctx, calls, boxes, state: ctx.state, marketState: ctx.marketState };
}

const OLD = { id: 'old-one', kind: 'plugin', enabled: true, version: '1.0.0' };
const NEW = { id: 'new-x', kind: 'plugin', enabled: false, version: '0.1.0' };

test('端到端：装完回到市场，那张卡从「安装」变成「已安装 / 管理」', async () => {
  const env = makeEnv({ stale: [{ ...OLD }], server: () => [{ ...OLD }, { ...NEW }] });
  const st = env.marketState.plugin;
  Object.assign(st, {
    all: [
      { id: 'new-x', name: '刚装好的', status: 'approved', installCode: 'abcd12' },
      { id: 'other-y', name: '没装的', status: 'approved', installCode: 'wxyz98' }
    ]
  });
  const box = env.boxes['#mk-list-plugin'];
  env.ctx.renderMarketList('plugin');            // 进页前那一刻画出来的列表
  st.rendered = true;
  env.calls.list.length = 0;
  assert.match(box.innerHTML, /data-mk-install="new-x"/, '前置：装之前 new-x 是可点的「安装」');

  env.ctx.window.switchTab('pluginmarket');      // 在锻造台确认安装之后回到市场
  await flush();

  const html = box.innerHTML;
  assert.match(html, /data-mk-manage="plugin\|new-x"/, '装完回到市场：new-x 应是「管理」');
  assert.equal((html.match(/mk-badge mk-ok">已安装</g) || []).length, 1, '应恰好出现一个「已安装」徽标');
  assert.doesNotMatch(html, /data-mk-install="new-x"/, '不能再出现可点的「安装」（否则会装成 xxx_1 副本）');
  assert.match(html, /data-mk-install="other-y"/, '没装的条目照常是「安装」');
  assert.deepEqual(env.calls.list, ['plugin'], '只重画了一次列表');
  assert.deepEqual(env.calls.shell, [], '没有重建外壳');
});

test('装完回到市场：后台对齐已装列表，且只重画列表区（不重建外壳）', async () => {
  // 进页那一刻 state.skills 还是装之前的（没有 new-x），后端已经有了
  const env = makeEnv({ stale: [{ ...OLD }], server: () => [{ ...OLD }, { ...NEW }] });
  env.marketState.plugin.rendered = true;          // 列表已在屏上
  assert.equal(env.ctx.window.switchTab('pluginmarket'), 'switched', '包装不得改变原 switchTab 的返回值');
  await flush();
  assert.equal(env.calls.api, 1, 'state.skills 非空也必须重新拉一次 /api/skills');
  assert.deepEqual(env.state.skills.map((m) => m.id).sort(), ['new-x', 'old-one'], '已装列表要对齐到后端现状');
  assert.deepEqual(env.calls.list, ['plugin'], '已上屏：只重画列表区');
  assert.deepEqual(env.calls.shell, [], '不得重建外壳（会丢滚动位置与搜索框焦点）');
  assert.equal(env.marketState.plugin.rendered, true, '只重画列表时 rendered 保持 true');
});

test('已装集合没变：请求照发，但一个字节都不重画', async () => {
  const env = makeEnv({ stale: [{ ...OLD }, { ...NEW }], server: () => [{ ...NEW }, { ...OLD }] });
  env.marketState.plugin.rendered = true;
  env.ctx.window.switchTab('pluginmarket');
  await flush();
  assert.equal(env.calls.api, 1);
  assert.deepEqual(env.calls.list, []);
  assert.deepEqual(env.calls.shell, []);
});

test('只是开关 / 版本变了（id 集合没变）：不重画', async () => {
  const env = makeEnv({
    stale: [{ ...OLD, enabled: true }, { ...NEW }],
    server: () => [{ ...OLD, enabled: false, version: '9.9.9' }, { ...NEW, enabled: true }]
  });
  env.marketState.plugin.rendered = true;
  env.ctx.window.switchTab('pluginmarket');
  await flush();
  assert.equal(env.calls.api, 1);
  assert.deepEqual([...env.calls.list, ...env.calls.shell], []);
});

test('卸载后回到市场同样对齐（集合变小也算变）', async () => {
  const env = makeEnv({ stale: [{ ...OLD }, { ...NEW }], server: () => [{ ...OLD }] });
  env.marketState.plugin.rendered = true;
  env.ctx.window.switchTab('pluginmarket');
  await flush();
  assert.deepEqual(env.calls.list, ['plugin']);
  assert.deepEqual(env.state.skills.map((m) => m.id), ['old-one']);
});

test('首次进入（state.skills 为空）：照旧走整页外壳', async () => {
  const env = makeEnv({ stale: [], server: () => [{ ...OLD }, { ...NEW }] });
  env.ctx.window.switchTab('pluginmarket');
  await flush();
  assert.equal(env.calls.api, 1);
  assert.deepEqual(env.calls.shell, ['plugin'], '列表还没画过：必须建外壳');
  assert.deepEqual(env.calls.list, []);
});

test('列表尚未上屏时已装集合变了：同样走外壳（没有列表可重画）', async () => {
  const env = makeEnv({ stale: [{ ...OLD }], server: () => [{ ...OLD }, { ...NEW }] });
  env.marketState.plugin.rendered = false;
  env.ctx.window.switchTab('pluginmarket');
  await flush();
  assert.deepEqual(env.calls.shell, ['plugin']);
  assert.deepEqual(env.calls.list, []);
});

test('非市场页签不触发任何请求与重画', async () => {
  const env = makeEnv({ stale: [{ ...OLD }], server: () => [{ ...OLD }, { ...NEW }] });
  env.ctx.window.switchTab('plugins');
  await flush();
  assert.equal(env.calls.api, 0);
  assert.deepEqual([...env.calls.list, ...env.calls.shell], []);
});

test('指纹只看"id + 装在哪一类"，与顺序 / 开关 / 版本无关', () => {
  const env = makeEnv({ stale: [], server: () => [] });
  const fp = (skills) => { env.state.skills = skills; return env.ctx.marketInstalledFingerprint(); };
  const a = fp([{ id: 'a', kind: 'plugin', enabled: true }, { id: 'b', enabled: false }]);
  assert.equal(fp([{ id: 'b' }, { id: 'a', kind: 'plugin', enabled: false }]), a, '顺序与开关不该改指纹');
  assert.notEqual(fp([{ id: 'a', kind: 'skill' }, { id: 'b' }]), a, '装在哪一类变了 = 卡片会变');
  assert.notEqual(fp([{ id: 'a', kind: 'plugin' }]), a, '少了 b');
  // 缺 id 的脏条目不参与（否则会产生 "undefined|skill" 这种噪声）
  assert.equal(fp([{ id: 'a', kind: 'plugin' }, { kind: 'plugin' }, null]), fp([{ id: 'a', kind: 'plugin' }]));
});

test('源码契约：ensureModuleState 不再"非空即返回"', () => {
  const fn = slice('async function ensureModuleState(kind) {', 'if (typeof orig !== \'function\') return;');
  assert.ok(!fn.includes('if (Array.isArray(state.skills) && state.skills.length) return false;'),
    '旧的早退必须删掉 —— 它让已装列表在别处变旧后永远对不回来');
  assert.ok(fn.includes("await api('/api/skills', { timeoutMs: 15000 })"), '对齐走内存态列表接口（不重扫磁盘）');
  assert.ok(fn.includes('marketInstalledFingerprint() !== before'), '只在已装集合变化时报告 changed');
});
