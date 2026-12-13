// 第十九轮 UX 补修批（审查遗漏项 + 悬空 P1）回归网。2026-12-04 晚。
// 覆盖 C8/C9（汇总时被丢弃的两条）与 A2/C2/C3/C4/C5/C7（无批次归属的五条）。
// 按 round16-18 口径用精确静态断言钉住，不依赖运行 DOM。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

// ── C8 导入覆盖策略：破坏性写入必须在确认框自证 ────────────────────────────
test('C8 导入确认弹窗写明策略，overwrite 走 danger 并逐会话列影响', () => {
  const src = read('ui/app/13-doctor.js');
  const at = src.indexOf('async function runBundleImportData');
  assert.ok(at > 0, 'runBundleImportData 应存在');
  const seg = src.slice(at, at + 2600);
  assert.match(seg, /const overwrite = b\.strategy === 'overwrite'/, '须按 strategy 分流');
  assert.match(seg, /策略：覆盖（以包为准）/, '覆盖态须明写策略');
  assert.match(seg, /策略：合并（按消息 id 去重/, '合并态须明写策略');
  assert.match(seg, /将被包内 \$\{pkgN\} 条替换/, '须逐会话列出覆盖影响');
  assert.match(seg, /danger: overwrite/, 'overwrite 须用 danger 样式');
  assert.match(seg, /确认覆盖导入/, '按钮文案须随策略变化');
});

// ── C9 修复提案：批准前必须看得到全部改动 ─────────────────────────────────
test('C9 修复提案默认展开全部 diff，多文件需勾选已核对', () => {
  const src = read('ui/app/13-doctor.js');
  const at = src.indexOf('function renderFixProposal');
  const seg = src.slice(at, at + 3200);
  assert.ok(!/i === 0 \? ' open' : ''/.test(seg), '不得只展开第一份 diff');
  assert.match(seg, /<details class="fix-diff" open>/, 'diff 须默认全部展开');
  assert.match(seg, /id="fix-ack-all"/, '多文件须有核对勾选');
  assert.match(seg, /已核对全部 <b>\$\{preview\.length\}<\/b> 份改动/, '勾选须写明份数');
  assert.match(seg, /个文件\$\{coreCount \? `，含 \$\{coreCount\} 个核心` : ''\}/, '按钮须标注文件数与核心数');
  // 按钮属性按独立锚点取（renderFixProposal 变长后固定窗口不够）
  const btnAt = src.indexOf('id="fix-approve-btn"');
  assert.ok(btnAt > 0, '批准按钮应存在');
  const btnSeg = src.slice(btnAt - 220, btnAt + 320);
  assert.match(btnSeg, /preview\.length > 1\) \? ' disabled'/, '多文件时批准按钮默认禁用');

  const bind = src.indexOf("$('#fix-ack-all')?.addEventListener('change'");
  assert.ok(bind > 0, '勾选须绑定解锁逻辑');
  const bseg = src.slice(bind, bind + 300);
  assert.match(bseg, /btn\.disabled = f\.busy \? true : !e\.target\.checked/);
});

// ── A2 桌宠显示/隐藏：两个入口语义一致 ────────────────────────────────────
test('A2 桌宠页内复选框改为即时命令，且只响应 change', () => {
  const src = read('ui/app/15-desktop-pet.js');
  assert.match(src, /async function dpSetVisibleImmediate\(want\)/, '须有即时切换函数');
  const at = src.indexOf('function dpInputChanged');
  const seg = src.slice(at, at + 700);
  assert.match(seg, /if \(target\.id === 'dp-visible'\)/, '须单独拦截显示开关');
  assert.match(seg, /if \(event\.type === 'change'\) dpSetVisibleImmediate/, '只在 change 上执行，避免双触发');
  assert.match(seg, /return;/, '显示开关不得再进草稿分区标记');

  const fn = src.indexOf('async function dpSetVisibleImmediate');
  const fseg = src.slice(fn, fn + 1200);
  assert.match(fseg, /box\.checked = !want/, '失败须回滚勾选态');
  assert.match(fseg, /settings: \{ visible: want \}/, '只提交 visible（后端为合并语义）');
});

// ── C2 送去修复：开关门槛页承接带入的诊断 ─────────────────────────────────
test('C2 修复开关关闭时展示带入诊断，开启后自动续跑提案', () => {
  const src = read('ui/app/13-doctor.js');
  const at = src.indexOf('if (!f.enabled) {');
  const seg = src.slice(at, at + 1600);
  assert.match(seg, /const seeded = !!\(f\.seed &&/, '须判断是否带入了诊断');
  assert.match(seg, /已带入的诊断（开启后会自动生成提案/, '须展示带入内容');
  assert.match(seg, /开启并生成提案/, '按钮文案须对齐真实动作');

  const sw = src.indexOf("$('#fix-switch-btn')?.addEventListener");
  const sseg = src.slice(sw, sw + 1400);
  assert.match(sseg, /if \(f\.seed && \(f\.seed\.question \|\| f\.seed\.answer\)\)/, '开启成功后须检查 seed');
  assert.match(sseg, /await runFixPropose\(\)/, '有 seed 时须自动续跑提案');
});

// ── C3 安装场景：锁住草稿切换，同时给退出口 ───────────────────────────────
test('C3 安装场景锁定草稿列表并给出放弃安装出口', () => {
  const src = read('ui/app/13-doctor.js');
  assert.match(src, /function renderForgeDraftsList\(lockReason = ''\)/, '草稿列表须支持锁定原因');
  assert.match(src, /const locked = !!lockReason;/);
  assert.match(src, /data-forge-open="\$\{esc\(d\.draftId\)\}"\$\{locked \? ' disabled title=/, '查看须可禁用');
  assert.match(src, /data-forge-drop-draft="\$\{esc\(d\.draftId\)\}"\$\{locked \? ' disabled/, '删除须可禁用');
  assert.match(src, /renderForgeDraftsList\(installing \?/, '安装中须传入锁定原因');
  assert.match(src, /id="forge-abandon-install"/, '须有放弃安装出口');
  const at = src.indexOf("$('#forge-abandon-install')?.addEventListener");
  assert.ok(at > 0, '放弃按钮须绑定');
  assert.match(src.slice(at, at + 300), /resetForgeDraftState\(\)/, '放弃须复用状态重置');
});

// ── C4 拉模型：反馈落到用户眼前这一层 ─────────────────────────────────────
test('C4 拉模型加入成功后就地回填弹窗字段并用 toast 提示', () => {
  const src = read('ui/app/08-modals.js');
  const at = src.indexOf('const hit = (state.providers || []).find');
  assert.ok(at > 0, '须按新模型反查 provider');
  const seg = src.slice(at, at + 1500);
  assert.match(seg, /mcPicked\.value = `\$\{hit\.id\}\|\|\|\$\{newModels\[0\]\}`/, '须回写 #mc-picked');
  assert.match(seg, /mcPick\.value = /, '须回写 #mc-model-pick');
  assert.match(seg, /window\.qaToast\?\./, '反馈须送到最上层');
  assert.match(seg, /if \(!filled\) await autoPickMainModelIfNeeded\(\)/, '已回填时不再弹第三层选择器');
});

// ── C5 导入：进度可见 + 重复安装说明白 ────────────────────────────────────
test('C5 导入进度接到界面，同名导入明确说明未覆盖', () => {
  const src = read('ui/app/09-community.js');
  assert.match(src, /function showImportProgress\(text\)/, '须有进度提示条');
  assert.match(src, /function hideImportProgress\(\)/);
  const at = src.indexOf('async function importModuleFiles');
  const seg = src.slice(at, at + 1800);
  assert.match(seg, /const before = new Set\(\(state\.skills \|\| \[\]\)\.map/, '须快照导入前 id');
  assert.match(seg, /showImportProgress\(t\)/, '无 onProgress 时须兜底显示进度');
  assert.match(seg, /finally \{\s*if \(typeof onProgress !== 'function'\) hideImportProgress\(\)/, '结束须清理提示条');

  const d = src.indexOf('function describeImportResult');
  const dseg = src.slice(d, d + 1400);
  assert.match(dseg, /const dupOf = \(id\) =>/, '须识别同名重复安装');
  assert.match(dseg, /本次没有覆盖它，而是并存装成了/, '须说明后端永不覆盖策略');
  // 原生桥路径也要有进度
  assert.match(src, /showImportProgress\(`正在导入 \$\{i \+ 1\}\/\$\{paths\.length\}/);
});

// ── C7 关闭路径统一：四条路行为一致且不再新开弹窗 ─────────────────────────
test('C7 自动选模型挂到 __onClose，多模型时不再弹新窗', () => {
  const src = read('ui/app/08-modals.js');
  assert.match(src, /async function autoPickMainModelIfNeeded\(\{ allowPicker = true \} = \{\}\)/);
  const at = src.indexOf('if (!allowPicker) {');
  assert.ok(at > 0, '须有"不弹选择器"分支');
  const seg = src.slice(at, at + 400);
  assert.match(seg, /模型目录里有 \$\{all\.length\} 个模型/, '多模型时须提示去哪选');
  assert.match(seg, /return false;/);

  const closeAt = src.indexOf('overlay.__onClose = () => {');
  assert.ok(closeAt > 0, '收尾须挂到 __onClose（四条关闭路径汇合点）');
  assert.match(src.slice(closeAt, closeAt + 300), /allowPicker: false/, '关闭路径不得再弹选择器');
  assert.ok(!/closeModelModal\(overlay\);\s*\n\s*\/\/ 关闭时兜底/.test(src), '旧"关闭按钮内收尾"须移除');
});
