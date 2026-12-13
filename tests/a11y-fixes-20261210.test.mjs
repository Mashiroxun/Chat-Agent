// 2026-12-10：可访问性 / 一致性修复回归。
// 目标：把本轮修复的「可验证契约」锁死，防止后续换肤/重构时静默退化。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const APP = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

test('修复层排在所有视觉层之后', () => {
  const html = read('ui/index.html');
  const base = html.indexOf('/01-base.css');
  const motion = html.indexOf('/10-motion-polish.css');
  const pet = html.indexOf('/desktop-pet-panel.css');
  const fixes = html.indexOf('/11-a11y-fixes.css');
  assert.ok(base > 0 && motion > base && pet > motion && fixes > pet, '11-a11y-fixes 必须最后加载');
});

test('强调色 / 选中态 / 控件边界 token 已建立且分角色', () => {
  const css = read('ui/01-base.css');
  assert.match(css, /--accent-text:\s*var\(--accent\)/, '强调文字 token 回指原版 accent');
  assert.match(css, /--sel-text:\s*var\(--pcl-sel\)/, '选中文字 token 回指原版 pcl-sel');
  assert.match(css, /--sel-text-on-white:\s*var\(--pcl-sel\)/, '白底选中文字 token 回指原版 pcl-sel');
  assert.match(css, /--line-control:\s*rgba\(255,\s*255,\s*255,\s*\.35\)/, '暗色控件边界 token');
  assert.match(css, /\[data-theme='light'\][\s\S]*?--accent-text:\s*var\(--accent\)/, '亮色强调文字 token 回指原版 accent');
  assert.match(css, /--line-control:\s*rgba\(0,\s*0,\s*0,\s*\.45\)/, '亮色控件边界 token');
});

test('顶栏与主按钮统一回原版亮蓝 + 白字', () => {
  const css = read('ui/05-dialogs.css');
  const fixes = read('ui/11-a11y-fixes.css');
  assert.match(css, /--topbar-1:\s*#4f92ff/, '顶栏亮蓝端点恢复');
  assert.match(css, /--topbar-2:\s*#3a7ce6/, '顶栏亮蓝暗端恢复');
  assert.match(css, /--btn-primary-1:\s*var\(--topbar-1\)/, '主按钮与顶栏同色（亮端）');
  assert.match(css, /--btn-primary-2:\s*var\(--topbar-2\)/, '主按钮与顶栏同色（暗端）');
  assert.match(fixes, /#topbar\s*\{[^}]*color:\s*#fff/s, '顶栏文字恢复白色');
  assert.match(fixes, /\.brand-sub\s*\{[^}]*background:\s*rgba\(255,\s*255,\s*255,\s*\.18\)/s, '版本徽章恢复白底透明白字');
});

test('选中态文字改走 --sel-text，不再直接用 --pcl-sel 做文字', () => {
  const fixes = read('ui/11-a11y-fixes.css');
  assert.match(fixes, /#tabs \.nav-item\.active\s*\{[^}]*color:\s*var\(--sel-text-on-white\)/s);
  assert.match(fixes, /\.sn-item\.on \.sn-t,[\s\S]{0,260}color:\s*var\(--sel-text\)/s);
  assert.match(fixes, /\.settings-menu-item\.active[\s\S]{0,400}color:\s*var\(--sel-text\)/s);
});

test('亮蓝顶栏 hover 恢复原版白色蒙层', () => {
  const fixes = read('ui/11-a11y-fixes.css');
  assert.match(fixes, /#tabs \.nav-item:not\(\.active\):hover\s*\{[^}]*background:\s*rgba\(255,\s*255,\s*255,\s*\.16\)/s);
  assert.match(fixes, /#tabs \.nav-btn\s*\{[^}]*background:\s*rgba\(255,\s*255,\s*255,\s*\.15\)/s);
  assert.match(fixes, /\.win-btn:not\(\.win-btn-close\):hover\s*\{[^}]*background:\s*rgba\(255,\s*255,\s*255,\s*\.18\)/s);
});

test('实心强调底 + 白字统一用 --accent-fill', () => {
  const base = read('ui/01-base.css');
  const fixes = read('ui/11-a11y-fixes.css');
  assert.match(base, /--accent-fill:\s*var\(--accent\)/, '实心强调底回指原版 accent');
  assert.match(fixes, /\.mod-flt-ind,[\s\S]{0,500}background-color:\s*var\(--accent-fill\)/s);
  assert.match(fixes, /\.auto-btn[\s\S]{0,400}background-color:\s*var\(--accent-fill\)/s);
  assert.match(base, /--danger-fill:\s*#b3261e/, '实心危险底 token');
  assert.match(base, /--success-fill:\s*#177a43/, '实心成功底 token');
  assert.match(fixes, /\.unread-pill,[\s\S]{0,260}background-color:\s*var\(--danger-fill\)/s);
  assert.match(fixes, /\.tool-dep-warn,[\s\S]{0,260}background-color:\s*var\(--danger-fill\)/s);
  assert.match(fixes, /\.tool-card\.enabled \.tool-checkbox-box\s*\{[^}]*background-color:\s*var\(--success-fill\)/s);
  assert.match(fixes, /\.ob-step\.done \.ob-step-dot,[\s\S]{0,260}background-color:\s*var\(--accent-fill\)/s);
});

test('淡色语义底上的文字改用专用 soft-fg token', () => {
  const base = read('ui/01-base.css');
  const fixes = read('ui/11-a11y-fixes.css');
  for (const token of ['--accent-soft-fg', '--danger-soft-fg', '--warning-soft-fg', '--success-soft-fg', '--muted-soft-fg']) {
    assert.ok(base.includes(token), `缺少 ${token}`);
  }
  assert.match(fixes, /\.status-done\s*\{[^}]*color:\s*var\(--success-soft-fg\)/s);
  assert.match(fixes, /\.status-error\s*\{[^}]*color:\s*var\(--danger-soft-fg\)/s);
  assert.match(fixes, /\.session-meta \.session-retry-btn,[\s\S]{0,500}color:\s*var\(--accent-soft-fg\)/s);
});

test('输入框默认边界使用 --line-control', () => {
  const fixes = read('ui/11-a11y-fixes.css');
  assert.match(fixes, /\.field input\[type='text'\][\s\S]{0,900}border-color:\s*var\(--line-control\)/s);
  assert.match(fixes, /\.fi-adapt-input,\s*\n\.mig-input,\s*\n\.fix-input/s, '弹窗/适配输入框也要覆盖');
});

test('卡片路径 11px 文字不再叠 opacity', () => {
  const fixes = read('ui/11-a11y-fixes.css');
  assert.match(fixes, /\.mcard-dir\s*\{[^}]*color:\s*var\(--fg-dim\);[^}]*opacity:\s*1;/s);
});

test('reduce 下所有卡片 stagger 延迟归零', () => {
  const fixes = read('ui/11-a11y-fixes.css');
  assert.match(fixes, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.mk-card,[\s\S]*?\.view\.qa-cards-enter \.mcard\s*\{[\s\S]*?animation-delay:\s*0ms\s*!important/s);
});

test('列表头按钮达到 24px，且只有清空使用危险 hover', () => {
  const html = read('ui/index.html');
  const css = read('ui/11-a11y-fixes.css');
  assert.match(html, /class="list-head-btn list-head-btn--danger"\s+id="session-clear-btn"/);
  assert.match(css, /\.list-head-btn\s*\{[^}]*height:\s*24px/s);
  assert.match(css, /\.list-head-btn--danger:hover[\s\S]{0,120}color:\s*var\(--red\)/s);
});

test('主顶栏关闭按钮的可访问名称与行为一致', () => {
  const html = read('ui/index.html');
  assert.match(html, /id="win-close-btn"[^>]*title="关闭（最小化到托盘）"[^>]*aria-label="关闭窗口（最小化到托盘）"/);
});

test('启动遮罩有对话框语义，并锁住背景主内容', () => {
  const html = read('ui/index.html');
  const core = read('ui/app/00-core.js');
  assert.match(html, /id="loading-overlay"[^>]*role="dialog"[^>]*aria-modal="true"[^>]*aria-labelledby="loading-title"[^>]*tabindex="-1"/);
  assert.match(core, /__qaBootInert\s*=\s*\[\$\('#tabs'\),\s*\$\('\.stage'\),\s*\$\('#bigpage'\)\]/);
  assert.match(core, /el\.inert\s*=\s*true/);
  assert.match(core, /el\.inert\s*=\s*false/);
});

test('全站 label→控件关联 + 字段级错误 helper', () => {
  const core = read('ui/app/00-core.js');
  assert.match(core, /function qaAssociateFieldLabels/);
  assert.match(core, /lb\.setAttribute\('for', ctrl\.id\)/);
  assert.match(core, /function __qaNextSiblingControl/);
  assert.match(core, /label:not\(\[for\]\)|querySelectorAll\('label'\)/, '非 .field 的兄弟式 label 也要覆盖');
  assert.match(core, /n\.matches\('\.field, label'\)/, '观察器要把动态插入的 label 也排进队列');
  assert.match(core, /n\.matches\('input, select, textarea'\)/, '控件晚到时要重扫父容器');
  assert.doesNotMatch(core, /__qaFieldDone/, '不能再用 WeakSet 永久跳过，否则控件替换后 for 会失效');
  assert.match(core, /function qaFieldError/);
  assert.match(core, /aria-invalid',\s*'true'/);
  assert.match(core, /aria-describedby/);
  assert.match(core, /function qaAnnounce/);
});

test('社区登录/发布的字段错误只保留一处提示', () => {
  const src = read('ui/app/09-community.js');
  const login = src.match(/if \(!loginId \|\| !password\)[\s\S]{0,260}?qaFieldError/)?.[0] || '';
  assert.match(login, /msg\.textContent = '';/, '字段级错误出现时状态行要清空');
  const pub = src.match(/if \(!displayName\)[\s\S]{0,220}?qaFieldError/)?.[0] || '';
  assert.match(pub, /msg\.textContent = '';/, '发布表单同样不能重复提示');
});

test('启动遮罩 Tab 只在遮罩 + 窗口控制内循环', () => {
  const core = read('ui/app/00-core.js');
  assert.match(core, /function qaBootTrapKeydown/);
  assert.match(core, /#win-controls \.win-btn/);
  assert.match(core, /document\.addEventListener\('keydown', qaBootTrapKeydown, true\)/);
  assert.match(core, /document\.removeEventListener\('keydown', qaBootTrapKeydown, true\)/);
});

test('提供商表单用字段级错误替代 qaAlert，并标 required', () => {
  const modals = read('ui/app/08-modals.js');
  assert.match(modals, /id="pa-baseurl"[^>]*required aria-required="true"/);
  assert.match(modals, /id="pa-apikey"[^>]*required aria-required="true"/);
  assert.match(modals, /qaFieldError\(overlay\.querySelector\('#pa-baseurl'\)/);
  assert.match(modals, /qaFieldError\(overlay\.querySelector\('#pa-apikey'\)/);
  assert.match(modals, /qaFieldError\(\$\('#fg-baseurl'\)/);
});

test('群发按钮拉取期间立即进入可见加载态', () => {
  const fb = read('ui/app/10-feedback.js');
  assert.match(fb, /setBroadcastBusy\(true\)/);
  assert.match(fb, /qaBtnBusy\(broadcastBtnAlt,\s*on\)/);
  assert.match(fb, /setBroadcastBusy\(false\)/);
  const css = read('ui/11-a11y-fixes.css');
  assert.match(css, /\.bp-act\.is-loading::after/);
});

test('就绪圆点的 aria-label 随状态重写', () => {
  const boot = read('ui/app/01-boot.js');
  assert.match(boot, /item\.setAttribute\('aria-label',\s*`\$\{stateWord\}：\$\{d\.title\}/);
  assert.match(boot, /stateWord = d\.ok \? '已就绪'/);
});

test('拖拽柄可聚焦，并支持上下方向键排序 + 播报', () => {
  const render = read('ui/app/06-settings-render.js');
  assert.match(render, /mcard-grip[^>]*tabindex="0"/);
  assert.match(render, /grip\.addEventListener\('keydown'/);
  assert.match(render, /qaAnnounce\(`已移到第 \$\{all\.indexOf\(cardEl\) \+ 1\} 项/);
});

test('字号 / 圆角 token 已接管高频裸值', () => {
  const base = read('ui/01-base.css');
  const workspace = read('ui/03-workspace.css');
  const usage = read('ui/04-usage.css');
  assert.match(base, /--fs-100:\s*11px/);
  assert.match(base, /--fs-600:\s*26px/);
  assert.match(base, /--radius-control:\s*6px/);
  assert.match(base, /--radius-card:\s*10px/);
  assert.match(base, /--radius-pill:\s*999px/);
  assert.match(workspace, /font-size:\s*var\(--fs-300\)/);
  assert.match(usage, /border-radius:\s*var\(--radius-card\)/);
  assert.doesNotMatch(workspace, /font-size:\s*14px;/);
  assert.doesNotMatch(usage, /border-radius:\s*10px;/);
});
