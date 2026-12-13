// 第十六轮（UI 主题一致性）回归网。
// 本轮修复全是 CSS + DOM 层：没有浏览器运行时，无法做真实视觉行为断言，
// 因此用**精确静态断言**钉住修复契约（与 round17-static-ui.test.mjs 同口径）。
// 真正的视觉/对比度已用独立脚本按 WCAG 公式实算（见工作日志），本文件只防回归。
// 2026-12-04。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const stripCssComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');

const BASE = 'ui/01-base.css';
const USAGE = 'ui/04-usage.css';
const STAGE = 'ui/06-stage.css';
const CORE = 'ui/app/00-core.js';

// ── P5：全局焦点兜底只在基础层，且全站唯一 ─────────────────────────────────
test('P5 全站 :focus-visible 兜底唯一，且位于基础层 01-base.css', () => {
  const all = ['01-base.css', '02-shell.css', '03-workspace.css', '04-usage.css',
    '05-dialogs.css', '06-stage.css', '07-connect.css', 'desktop-pet-panel.css'];
  const bare = [];
  for (const rel of all) {
    const src = stripCssComments(read(`ui/${rel}`));
    for (const m of src.matchAll(/^:focus-visible\s*\{/gm)) bare.push({ rel, at: m.index });
  }
  assert.equal(bare.length, 1, `裸 :focus-visible 兜底应全站唯一，实得 ${bare.length} 处`);
  assert.equal(bare[0].rel, '01-base.css', `兜底应在基础层，实得 ${bare[0].rel}`);
  // 兜底内容不得被改写：只管颜色/粗细/偏移，不碰 border-radius
  const rule = stripCssComments(read(BASE)).match(/:focus-visible\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(rule, /outline:\s*2px solid var\(--accent\)/);
  assert.match(rule, /outline-offset:\s*2px/);
  assert.ok(!/border-radius/.test(rule), '焦点环不得强制 border-radius（会让圆角按钮聚焦时变方）');
});

test('P5 04-usage.css 不再定义裸 :focus-visible 兜底（只留迁移说明）', () => {
  const src = stripCssComments(read(USAGE));
  assert.ok(!/^:focus-visible\s*\{/m.test(src), '04-usage.css 仍留全站焦点兜底');
});

// ── P1：自定义强调色的派生规则完整 ────────────────────────────────────────
test('P1 暗色分支：6 个 accent 系 token 全部由 --accent 派生', () => {
  const src = stripCssComments(read(BASE));
  const block = src.match(/:root\[data-accent-custom\]\s*\{([^}]*)\}/)?.[1];
  assert.ok(block, '缺少 :root[data-accent-custom] 派生块');
  for (const name of ['--accent-hi', '--accent-soft', '--pcl-sel', '--hint-fg', '--btn-hl', '--btn-normal']) {
    assert.match(block, new RegExp(`${name}:\\s*color-mix\\(in srgb, var\\(--accent\\)`),
      `${name} 未从 --accent 派生`);
  }
  // 顶栏必须保持固定蓝：跟随亮色强调色会让白字对比度掉到 1.6–2.6:1
  assert.ok(!/--topbar-1|--topbar-2/.test(block), '顶栏不得参与派生（白字对比度风险）');
});

test('P1 亮色分支：派生方向为混黑，且不覆盖顶栏与 btn-normal', () => {
  const src = stripCssComments(read(BASE));
  const block = src.match(/\[data-theme='light'\]\[data-accent-custom\]\s*\{([^}]*)\}/)?.[1];
  assert.ok(block, '缺少亮色自定义派生块');
  assert.match(block, /--accent-hi:\s*color-mix\(in srgb, var\(--accent\) 70%, black\)/);
  // --pcl-sel 两个主题同用 70% 混黑，只在暗色分支定义一次即可，亮色分支不重复覆盖
  assert.ok(!/--pcl-sel/.test(block), '亮色分支无需重复 --pcl-sel（暗色分支已定义同值）');
  assert.ok(!/--topbar|--btn-normal/.test(block), '亮色分支不得覆盖顶栏 / btn-normal');
});

test('P1 applyUiCustom 打/清 data-accent-custom 标记', () => {
  const src = stripCssComments(read(CORE));
  assert.match(src, /isHexColor\(u\.accent\)\)\s*\{[\s\S]{0,300}?root\.setAttribute\('data-accent-custom', '1'\)/);
  assert.match(src, /root\.style\.removeProperty\('--accent'\);\s*root\.removeAttribute\('data-accent-custom'\)/);
});

test('P1 主导航激活态用 var(--pcl-sel)，无硬编码蓝', () => {
  const src = stripCssComments(read(STAGE));
  const block = src.match(/#tabs \.nav-item\.active\s*\{\s*background:\s*#fff;\s*color:\s*([^;]+);/)?.[1];
  assert.equal(block?.trim(), 'var(--pcl-sel)', `主导航激活态颜色应走 --pcl-sel，实得 ${block}`);
  assert.ok(!/#2b76dd/.test(stripCssComments(read(STAGE))), '仍有 #2b76dd 硬编码蓝');
});

// ── 整活主题：补齐 accent 系派生（与本轮 P1 同口径）──────────────────────────
test('整活主题 data-theme=? 补齐 6 个 accent 系派生', () => {
  const src = stripCssComments(read(USAGE));
  const block = src.match(/\[data-theme='\?'\]\s*\{([\s\S]*?)\n\}/)?.[1];
  assert.ok(block, '缺少整活主题块');
  for (const name of ['--accent-hi', '--accent-soft', '--pcl-sel', '--hint-fg', '--btn-hl']) {
    assert.match(block, new RegExp(`${name}:\\s*color-mix\\(in srgb, var\\(--accent\\)`),
      `整活主题 ${name} 未派生`);
  }
  assert.match(block, /--accent:\s*#ff3df2/, '整活主题主色被改写');
  assert.ok(!/--btn-normal:.*color-mix/.test(block), '整活主题 btn-normal 应保持浅紫、不派生');
});

// ── 结构健全性 ──────────────────────────────────────────────────────────────
test('本轮改动的 CSS 括号配平', () => {
  for (const rel of [BASE, USAGE, STAGE]) {
    const src = read(rel);
    let depth = 0;
    for (const ch of src) {
      if (ch === '{') depth++;
      else if (ch === '}' && --depth < 0) assert.fail(`${rel} 存在多余右括号`);
    }
    assert.equal(depth, 0, `${rel} 括号未闭合，残余深度 ${depth}`);
  }
});
