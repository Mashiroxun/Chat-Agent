// 2026-12-08：UI 动效 / 布局补洞回归。
// 这一轮不是“再加点动画”，而是把用户反复能抓到的几处“这里怎么没动画 /
// 这里挤成这样”钉死，避免以后又把它们改回去：
//   1) 非 .collapsible 的 <details> 展开 / 收起也要有高度动画；
//   2) 技能 / 插件 / 人设卡的版本徽章不再挤占标题；
//   3) 记忆列表的常驻删除按钮不再把群名压到 3 个字；
//   4) 桌宠空提示条不占位；
//   5) 设置左栏快捷开关 / 弹窗关闭按钮的悬停底色不再硬切。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const APP = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

test('普通 <details>：统一补高度展开 / 收起动画', () => {
  const core = read('ui/app/00-core.js');
  const shell = read('ui/02-shell.css');

  assert.match(core, /function bindDetailsHeightAnim\(\)/, '要有普通 details 的动画驱动');
  assert.match(core, /qa-det-expanding/, '展开时要挂动画类');
  assert.match(core, /--qa-det-from/, '起始高度要写成 CSS 变量');
  assert.match(core, /--qa-det-to/, '目标高度要写成 CSS 变量');
  assert.match(core, /MAX_ANIM_HEIGHT = 860/, '超长内容要跳过逐帧高度动画');
  assert.match(core, /d\.classList\.contains\('collapsible'\)/, '.collapsible 已有自己的驱动，不能重复接管');

  assert.match(shell, /@keyframes qaDetOpen/, '要有 qaDetOpen 高度动画');
  assert.match(shell, /@keyframes qaDetClose/, '要有 qaDetClose 高度动画');
  assert.match(shell, /details\.qa-det-expanding\s*\{[^}]*animation:\s*qaDetOpen/s, '展开动画要挂在 details 上');
  assert.match(shell, /details\.qa-det-collapsing\s*\{[^}]*animation:\s*qaDetClose/s, '收起动画要挂在 details 上');
  assert.match(shell, /details\.qa-det-expanding,\s*\ndetails\.qa-det-collapsing\s*\{[^}]*overflow:\s*hidden/s,
    '动画期间要裁掉溢出的内容');
});

test('模块卡：版本徽章移到信息区右下角，标题不再被压到 5 个字', () => {
  const css = read('ui/04-usage.css');
  assert.match(css, /\.mcard-info\s*\{\s*position:\s*relative;\s*\}/, '信息区要作为徽章的定位上下文');
  assert.match(css, /\.mcard-info \.skill-card__ver\s*\{[^}]*position:\s*absolute;[^}]*right:\s*0;[^}]*bottom:\s*0;/s,
    '版本徽章要固定到右下角');
  assert.match(css, /\.mcard-info \.mcard-dir,\s*\n\.mcard-info \.ps-global-note\s*\{[^}]*padding-right:\s*64px;/s,
    '目录 / 人设说明右侧要给徽章留位置');
});

test('记忆列表：删除按钮浮出，不再挤占群名宽度', () => {
  const css = read('ui/06-stage.css');
  assert.match(css, /#memory-items \.bp-row > \.mem-del-chat\s*\{[^}]*position:\s*absolute;[^}]*opacity:\s*0;[^}]*pointer-events:\s*none;/s,
    '删除按钮要绝对定位并默认隐藏');
  assert.match(css, /#memory-items \.bp-row:hover > \.mem-del-chat,\s*\n#memory-items \.bp-row > \.mem-del-chat:focus-visible\s*\{[^}]*opacity:\s*1;[^}]*pointer-events:\s*auto;/s,
    '悬停 / 键盘聚焦时要能点删除');
  assert.match(css, /#memory-items \.bp-row:hover > \.cc-pill\s*\{\s*opacity:\s*0;\s*\}/,
    '悬停时计数胶囊要让位，避免和删除按钮叠字');
});

test('桌宠空提示条不占位', () => {
  const css = read('ui/desktop-pet-panel.css');
  assert.match(css, /\.dp-inline-note:empty\s*\{\s*display:\s*none;\s*\}/,
    '没有内容的 dp-inline-note 不应画出一条空凹槽');
});

test('悬停底色补过渡：设置快捷开关行 + 弹窗关闭按钮', () => {
  const stage = read('ui/06-stage.css');
  const dialogs = read('ui/05-dialogs.css');
  assert.match(stage, /\.settings-quick \.sq-row\s*\{[^}]*transition:\s*background-color \.15s/s,
    '快捷开关行的悬停底色要有 150ms 过渡');
  assert.match(stage, /\.settings-quick \.sq-t\s*\{[^}]*transition:\s*color \.15s/s,
    '快捷开关文案变色也要过渡');
  const close = dialogs.match(/\.model-modal-close,\s*\.modal-x,\s*\.ut-close,\s*\.skset-x\s*\{[^}]*\}/s)?.[0] || '';
  assert.ok(close, '找不到弹窗关闭按钮的基础规则');
  assert.match(close, /transition:[\s\S]*background-color \.15s/, '关闭按钮的悬停灰底要过渡');
});
