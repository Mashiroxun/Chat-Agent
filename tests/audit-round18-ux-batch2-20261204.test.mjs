// 第十八轮 UX 第二批（保存语义 / 覆盖保护 / 状态反馈）回归网。2026-12-04。
// 全部为 DOM/CSS 交互契约，按 round16/17 口径用精确静态断言钉住。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

// ── B5 外观恢复默认：文案与实际行为一致 ─────────────────────────────────────
test('B5 外观恢复默认的行内提示如实告知会清除背景图', () => {
  const src = read('ui/app/06-settings-render.js');
  const at = src.indexOf('cfg-uicustom-reset');
  const seg = src.slice(at, at + 700);
  assert.match(seg, /同时会清除本地背景图/, '须告知会清背景图');
  assert.ok(!/不动下面的「界面背景」/.test(seg), '不得保留与确认框矛盾的旧提示');
  assert.match(seg, /壁纸来源.*不受影响/, '须说明壁纸来源不受影响');
});

// ── B3 测试连接：改名并标注作用域 ──────────────────────────────────────────
test('B3 测试连接改名刷新状态，结果标注已保存配置', () => {
  const src = read('ui/app/03-connection.js');
  assert.match(src, /id="conn-test-btn"[^>]*>刷新状态<\/button>/);
  assert.ok(!/>测试连接<\/button>/.test(src), '不得残留旧按钮文案');
  const at = src.indexOf("const testBtn = $('#conn-test-btn')");
  const seg = src.slice(at, at + 1800);
  assert.match(seg, /已保存配置/, '结果须标注测的是已保存配置');
});

// ── A6 协议下拉：幂等确认 + 持久反馈 ───────────────────────────────────────
test('A6 协议按钮改名确认协议，成功/失败提示持久显示', () => {
  const src = read('ui/app/08-modals.js');
  assert.match(src, /id="mg-protocol-save"[^>]*>确认协议<\/button>/);
  const at = src.indexOf('const paintTip =');
  const seg = src.slice(at, at + 900);
  assert.match(seg, /persistent = false/, 'paintTip 须支持持久模式');
  assert.match(seg, /if \(text && !persistent\)/, '持久提示不得被 2.6 秒定时器清空');
  assert.match(src, /paintTip\('已保存 ✓', 'var\(--green\)', true\)/, '成功提示须持久');
  assert.match(src, /paintTip\('保存失败', 'var\(--red, #e5484d\)', true\)/, '失败提示须持久');
});

// ── A4 saved:false / 409：qaToast 参数修正 ─────────────────────────────────
test('A4 qaToast 传对象参数而非字符串 warn', () => {
  const src = read('ui/app/00-core.js');
  assert.ok(!/qaToast\([^)]*,\s*'warn'\)/.test(src), '不得残留字符串 warn 参数');
  assert.match(src, /\{ tone: 'err', timeout: 8000 \}/);
  // 两处：409 冲突 + saved:false
  assert.equal((src.match(/tone: 'err', timeout: 8000/g) || []).length, 2,
    '409 冲突与 saved:false 都应升格为 err + 8 秒');
});

// ── A5 取消按钮统一走脏守卫 ────────────────────────────────────────────────
test('A5 四个配置弹窗的取消按钮统一走 __requestClose', () => {
  const src = read('ui/app/08-modals.js');
  for (const id of ['persona-add-cancel', 'mc-cancel', 'ma-cancel', 'pa-cancel']) {
    const re = new RegExp(`querySelector\\('#${id}'\\)\\.addEventListener\\('click', \\(\\) => overlay\\.__requestClose\\(\\)\\)`);
    assert.match(src, re, `${id} 未走脏守卫`);
  }
});

// ── A3 重置冻结：持久横幅 + inert ──────────────────────────────────────────
test('A3 重置成功后表单 inert 且挂外部持久横幅', () => {
  const src = read('ui/app/07-settings-events.js');
  const at = src.indexOf('resetInProgress = true;');
  const seg = src.slice(at, at + 1800);
  assert.match(seg, /form\.setAttribute\('inert', ''\)/, '表单须置 inert');
  assert.match(seg, /qa-reset-frozen-banner/, '须有持久横幅 id');
  assert.match(seg, /host\.insertBefore\(banner/, '横幅须插在 #settings-form 外部');
  assert.match(seg, /aria-disabled/, '无障碍属性须同步');
});

// ── A7 拉取模型：用当前输入 Key（后端已支持，不改后端）───────────────────────
test('A7 拉取模型把未保存的明文 Key 传给后端显式字段', () => {
  const src = read('ui/app/08-modals.js');
  const at = src.indexOf("overlay.querySelector('#mc-fetch-models').addEventListener");
  const seg = src.slice(at, at + 2200);
  assert.match(seg, /typedKey !== revealedKey/, '须排除「显示」读出的旧 Key');
  assert.match(seg, /apiKey: explicitKey/, '须把当前 Key 作为 body.apiKey 传后端');
  assert.match(seg, /\.\.\.\(explicitKey \? \{ apiKey: explicitKey \} : \{\}\)/, '空 Key 时不得传字段');
  assert.match(src, /本次拉取会用它/, '按钮 title 须同步新语义');
});

// ── B4 侧栏档位开关：关闭时恢复快照 ────────────────────────────────────────
test('B4 群聊@才响应关闭时恢复前值而非固定 3 档 50%', () => {
  const src = read('ui/app/06-settings-render.js');
  assert.match(src, /let atOnlyPrevContext = null/, '须有模块级前值快照');
  const at = src.indexOf("// 「群聊 @ 才响应」：开 = 拨到 1 档");
  const seg = src.slice(at, at + 3600);
  // 2026-12-06：首次渲染就是开态时 dataset 还没标记（wasOn=false），
  // 需要补一份快照；已有快照时绝不覆盖。
  assert.match(seg, /if \(!wasOn \|\| !atOnlyPrevContext\)/, '只在关→开或快照缺失时记快照');
  assert.match(src, /peak:[\s\S]{0,120}\.peakSchedule\?\.peak\?\.sliderPos/, '须记峰谷 peak 点');
  assert.match(src, /valley:[\s\S]{0,120}\.peakSchedule\?\.valley\?\.sliderPos/, '须记峰谷 valley 点');
  assert.match(seg, /Number\(snap\?\.contextSliderPos\)/, '关时须恢复快照');
  assert.match(seg, /valleyPos/, '峰谷双点须分别恢复');
});

// ── C6 意见草稿：可见可清 ──────────────────────────────────────────────────
test('C6 意见草稿回填时显示提示并提供清空入口', () => {
  const src = read('ui/app/10-feedback.js');
  assert.match(src, /function fbHasDraft\(/, '须有草稿判据');
  assert.match(src, /function fbClearDraft\(/, '须有清空函数');
  assert.match(src, /id="fb-draft-note"[^>]*\$\{fbHasDraft\(draft\)/, '有草稿时才显示提示');
  assert.match(src, /id="fb-draft-clear"/, '须有清空按钮');
  assert.match(src, /localStorage\.removeItem\(FB_DRAFT_KEY\)/, '清空须删 localStorage');
  assert.match(src, /overlay\.__fbState = state2/, '须暴露 state2 供清空图片');
  assert.match(src, /cnt\.textContent = '0'/, '清空须同步图片计数');
});

// ── B1 用量页插件块状态 ────────────────────────────────────────────────────
test('B1 插件块有独立状态行，切范围/成功/失败三态覆盖', () => {
  const src = read('ui/app/04-archive-usage.js');
  assert.match(src, /data-plugin-status/, '须有块内状态锚点');
  assert.match(src, /function pluginStatus\(/, '须有状态更新函数');
  const at = src.indexOf('async function loadPluginUsage');
  const seg = src.slice(at, at + 3200);
  assert.match(seg, /正在更新.*下方暂时仍是/, '切范围时须标注旧数据范围');
  assert.match(seg, /插件数据已更新至/, '成功须撤掉加载态');
  assert.match(seg, /pluginStatus\(`⚠️ \$\{errText\}`, 'err'\)/, '失败须写可见状态行');
  assert.ok(seg.indexOf('pluginStatus') < seg.indexOf("$('#usage-page [data-table=\"plugins\"] tbody')"),
    '状态行须写在折叠表格之前（失败提示先到视线所在）');
});

test('B1 插件状态行 CSS 存在', () => {
  const css = read('ui/04-usage.css');
  assert.match(css, /\[data-block='plugins'\] > \.usage-plugin-status/, '须有状态行样式');
});
