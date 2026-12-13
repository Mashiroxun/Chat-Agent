// 扩展页（技能 / 插件）切页顶部"跳一下"修复回归网（2026-12-07）。
// 问题：从别处切到技能/插件页时 loadModulePage 缓存命中分支无条件 renderModulePage，
//       整块 innerHTML 覆盖顶部（标题/按钮/两排筛选/卡片）；工具注册表回包再画一次，
//       叠加 .view.active 的 180ms 入场位移 → 顶部肉眼可见抖一下。
// 修复：① switchTab 传 quiet:true；② 新增 moduleRenderSig（数据+搜索+状态筛选+
//       来源筛选+拖拽顺序），quiet 且签名未变则整页短路；③ 工具注册表到位只回填
//       数据不再重画；④ renderModulePage 统一写签名。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const CORE = read('ui/app/00-core.js');
const RENDER = read('ui/app/06-settings-render.js');

test('switchTab 进技能/插件页时传 quiet:true', () => {
  assert.match(CORE, /if \(name === 'skills'\) loadModulePage\('skill', \{ quiet: true \}\);/,
    '技能页必须 quiet 进入');
  assert.match(CORE, /if \(name === 'plugins'\) loadModulePage\('plugin', \{ quiet: true \}\);/,
    '插件页必须 quiet 进入');
});

test('loadModulePage 接受 quiet 参数', () => {
  assert.match(RENDER,
    /async function loadModulePage\(kind, \{ rescan = false, fresh = false, quiet = false \} = \{\}\)/,
    '函数签名须声明 quiet，默认 false 保证其它入口行为不变');
});

test('moduleRenderSig 覆盖全部会改变页面 HTML 的内存态', () => {
  const start = RENDER.indexOf('function moduleRenderSig(kind)');
  const end = RENDER.indexOf('\n}', start);
  const fn = RENDER.slice(start, end);
  assert.match(fn, /moduleStateFingerprint\(\)/, '必须含数据指纹');
  assert.match(fn, /MODULE_QUERY\[kind\]/, '必须含搜索词');
  assert.match(fn, /MODULE_FILTER\[kind\]/, '必须含状态筛选');
  assert.match(fn, /MODULE_SOURCE\[kind\]/, '必须含来源筛选');
  assert.match(fn, /moduleOrder/, '必须含拖拽顺序');
});

test('缓存命中路径：quiet + 签名一致 + 已有卡片 → 跳过整页渲染', () => {
  const start = RENDER.indexOf('// ① 缓存命中：同步出页，后台对齐');
  const end = RENDER.indexOf('// ② / ③ 需要等数据', start);
  const seg = RENDER.slice(start, end);
  assert.match(seg, /const sig = moduleRenderSig\(kind\);/, '须先算签名');
  assert.match(seg, /const skip = quiet && box\.__moduleSig === sig && !!box\.querySelector\('\.module-grid'\)/,
    '短路三条件：quiet、签名一致、DOM 已渲染过');
  assert.match(seg, /if \(!skip\) renderModulePage\(kind\);/, '命中则跳过渲染');
});

test('工具注册表到位后不再二次重画整页', () => {
  const start = RENDER.indexOf('// ① 缓存命中：同步出页，后台对齐');
  const end = RENDER.indexOf('// ② / ③ 需要等数据', start);
  const seg = RENDER.slice(start, end);
  // toolsP.then 整块里不能再出现 renderModulePage 调用
  const tp = seg.indexOf('if (toolsP) {');
  const tpEnd = seg.indexOf('// 技能页自己', tp);
  const block = seg.slice(tp, tpEnd);
  assert.ok(!/renderModulePage\s*\(/.test(block),
    '工具注册表回填分支禁止任何 renderModulePage 调用');
});

test('行为验证：数据没变签名稳定，页内改搜索/筛选/顺序签名随之变化', () => {
  const start = RENDER.indexOf('function moduleRenderSig(kind)');
  const end = RENDER.indexOf('\n}', start) + 2;
  const fnSrc = RENDER.slice(start, end);
  const sandbox = {
    state: { skills: [], config: { ui: { moduleOrder: [] } } },
    MODULE_QUERY: { skill: '', plugin: '' },
    MODULE_FILTER: { skill: 'all', plugin: 'all' },
    MODULE_SOURCE: { skill: 'all', plugin: 'all' },
    moduleStateFingerprint: () => 'DATA#0',
    JSON
  };
  vm.createContext(sandbox);
  vm.runInContext(fnSrc, sandbox);
  const base = sandbox.moduleRenderSig('skill');
  assert.equal(sandbox.moduleRenderSig('skill'), base, '同样输入签名必须稳定 → 切页能短路');
  sandbox.MODULE_QUERY.skill = '天气';
  assert.notEqual(sandbox.moduleRenderSig('skill'), base, '改搜索词必须换签名 → 强制重画');
  sandbox.MODULE_QUERY.skill = '';
  sandbox.MODULE_FILTER.skill = 'on';
  assert.notEqual(sandbox.moduleRenderSig('skill'), base, '改状态筛选必须换签名');
  sandbox.MODULE_FILTER.skill = 'all';
  sandbox.MODULE_SOURCE.skill = 'builtin';
  assert.notEqual(sandbox.moduleRenderSig('skill'), base, '改来源筛选必须换签名');
  sandbox.MODULE_SOURCE.skill = 'all';
  sandbox.state.config.ui.moduleOrder = ['a', 'b'];
  assert.notEqual(sandbox.moduleRenderSig('skill'), base, '拖拽换序必须换签名');
  assert.equal(sandbox.moduleRenderSig('skill'), sandbox.moduleRenderSig('skill'), '换序后签名仍稳定');
});

test('renderModulePage 写完 DOM 后统一登记签名', () => {
  const start = RENDER.indexOf('function renderModulePage(kind, target, opts)');
  const end = RENDER.indexOf('/** 供渲染测试按名取用', start);
  const fn = RENDER.slice(start, end);
  assert.match(fn, /box\.innerHTML = html;/, '仍须写 DOM');
  assert.match(fn, /if \(!target\) box\.__moduleSig = moduleRenderSig\(kind\);/,
    '只有主页面（非 compact/target）才登记签名，避免污染会话设置右栏');
  const sigAt = fn.indexOf('box.__moduleSig = moduleRenderSig(kind)');
  const domAt = fn.indexOf('box.innerHTML = html');
  assert.ok(domAt < sigAt, '签名必须在 DOM 写完之后登记');
});
