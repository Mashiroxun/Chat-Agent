// 第十七轮 UX P0 修复回归（2026-12-04）。
// P0-1 群发误发不可中止 / P0-2 人设「应用」名实不符。
// CSS/DOM 层无浏览器运行时，用精确静态断言钉住交互契约（同 round16/round17 口径）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

// ── P0-1 群发：确认阶段 + 可中止 ───────────────────────────────────────────
test('P0-1 群发发送前必须先进入确认阶段，不直接发请求', () => {
  const src = read('ui/app/10-feedback.js');
  assert.match(src, /let confirmStage = false;/, '缺少确认阶段状态');
  // 点发送的第一阶段只校验+进确认，然后 return —— 不能落到 api(test-send)
  const handler = src.slice(src.indexOf("sendBtn.addEventListener('click'"));
  const firstStage = handler.slice(0, handler.indexOf('// 阶段二'));
  assert.match(firstStage, /if \(!confirmStage\) \{/);
  assert.match(firstStage, /enterConfirm\(picked, text\)/);
  assert.match(firstStage, /return;/, '确认阶段必须 return，不得继续到真发');
  assert.ok(!/api\(`\/api\/chats/.test(firstStage), '第一阶段不得调用 test-send');
});

test('P0-1 确认视图展示目标数量、目标名与消息全文', () => {
  const src = read('ui/app/10-feedback.js');
  assert.match(src, /id="bc-confirm-count"/);
  assert.match(src, /id="bc-confirm-targets"/);
  assert.match(src, /id="bc-confirm-text"/);
  const fn = src.slice(src.indexOf('const enterConfirm ='), src.indexOf('const exitConfirm ='));
  assert.match(fn, /bc-confirm-count.*picked\.length/s, '须写入真实目标数');
  assert.match(fn, /picked\.slice\(0, 8\)/, '须列出目标名（限 8 个）');
  assert.match(fn, /另 \$\{picked\.length - shown\.length\} 个目标/, '超出部分须说明剩余数');
  assert.match(fn, /bc-confirm-text.*textContent = text/s, '须展示消息全文');
});

test('P0-1 发送中提供停止通道，循环在下一个目标前检查', () => {
  const src = read('ui/app/10-feedback.js');
  assert.match(src, /let stopSend = false;/);
  assert.match(src, /id="bc-stop"/, '缺少停止发送按钮');
  assert.match(src, /stopBtn\.addEventListener\('click'/, '停止按钮须绑定事件');
  const loop = src.slice(src.indexOf('for (const key of picked)'), src.indexOf('const okCount'));
  assert.match(loop, /if \(stopSend \|\| ac\.signal\.aborted\)/, '循环须检查停止标志与中止信号');
  assert.match(loop, /break;/, '停止后须跳出循环');
  assert.match(loop, /已发出的无法撤回/, '须如实告知已发部分不可撤回');
});

test('P0-1 确认阶段 Esc 退回编辑而非丢失内容，发送中停止按钮可用', () => {
  const src = read('ui/app/10-feedback.js');
  assert.match(src, /if \(confirmStage\) \{ exitConfirm\(\); return; \}/);
  assert.ok(/stopBtn\.disabled = false/.test(src), '发送开始时必须启用停止按钮');
  assert.ok(/stopBtn\.hidden = true/.test(src), '发送结束须隐藏停止按钮');
});

// ── P0-2 人设：文案语义 + 徽标两态 ─────────────────────────────────────────
test('P0-2 按钮文案与真实语义一致：存入人设库 / 立即使用', () => {
  const src = read('ui/app/17-persona-market.js');
  assert.match(src, /data-pm-try[^\n]*>立即使用<\/button>/, '试用须改名立即使用');
  assert.match(src, /data-pm-apply[^\n]*>存入人设库<\/button>/, '应用须改名存入人设库');
  assert.ok(!/>\s*试用\s*<\/button>/.test(src), '不得残留「试用」按钮文案');
  assert.ok(!/>\s*应用\s*<\/button>/.test(src), '不得残留「应用」按钮文案');
  assert.match(src, /label: '立即使用这个人设'/, '预览弹窗底部动作须同步');
});

test('P0-2 徽标拆两态：使用中（正文匹配）/ 已收藏（sourceId）', () => {
  const src = read('ui/app/17-persona-market.js');
  assert.match(src, /function personaActiveIds\(\)/, '缺少使用中判据函数');
  const fn = src.slice(src.indexOf('function personaActiveIds()'), src.indexOf('/* ═', src.indexOf('function personaActiveIds()')));
  assert.match(fn, /persona\?\.roleText|persona\.roleText/, '使用中须比对当前 roleText');
  assert.match(fn, /String\(p\.text.*\)\.trim\(\) === cur/, '须按正文匹配（与 19-personas 同口径）');
  // 从 applied 声明起切到该 render 函数结尾（bindPersonaList() 在文件更靠前也出现过，
  // 不能用 indexOf 找终点；这里取固定窗口覆盖整个列表 map）
  const badge = src.slice(src.indexOf('const applied = personaAppliedIds()'), src.indexOf('const applied = personaAppliedIds()') + 2600);
  assert.match(badge, /mk-ok">使用中</, '须有使用中徽标');
  assert.match(badge, /mk-badge">已收藏</, '须有已收藏徽标');
  assert.ok(!/mk-ok">已应用/.test(badge), '不得再用单一「已应用」绿标');
});

test('P0-2 操作结果与成功文案按 applyNow 区分，不再都写「已应用」', () => {
  const src = read('ui/app/17-persona-market.js');
  assert.match(src, /btn\.textContent = applyNow \? '使用中' : '已收藏'/, '按钮回填须区分两态');
  assert.match(src, /当前人设未变，要用它请点「立即使用」/, '入库成功须提示当前人设未变');
  assert.match(src, /const label = applyNow \? '使用中…' : '存入中…'/, 'in-flight 文案须对齐');
});
