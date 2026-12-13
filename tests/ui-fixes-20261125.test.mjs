// 2026-11-25 UI 交互专项审查：3 个已确认 bug 的回归网。
// 与 ui-logic-guards 同风格——这些修复都在渲染进程时序/状态里，后端测试碰不到，
// 用"源码契约 + 纯逻辑实测"钉住，防止后续重构把它们悄悄改回去。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, 'ui/app', rel), 'utf8');
const slice = (src, from, to) => {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `找不到起点：${from}`);
  const b = src.indexOf(to, a);
  assert.ok(b > a, `找不到终点：${to}`);
  return src.slice(a, b);
};

test('连接向导：同名 radio 组按 value 配对，用户选的号码重绘后不丢', () => {
  const src = read('03-connection.js');
  const fn = slice(src, 'function connAutoRepaint()', 'for (const s of scrolls)');
  // 采集：radio/checkbox 必须记下 value 作为组内唯一标识
  assert.ok(/el\.type === 'checkbox' \|\| el\.type === 'radio'/.test(fn)
    && fn.includes('s.value = el.value'), 'radio/checkbox 必须记录 value');
  // 回填：同名 radio 组按 name 收集成数组
  assert.ok(fn.includes('const byName = new Map()'), '必须按 name 建同名控件组');
  assert.ok(fn.includes('byName.get(el.name).push(el)'), '同名控件必须全部收集，不能只留第一个');
  // 回填：组内用 value 精确定位，而不是整组命中 byKey 的第一个
  assert.ok(fn.includes('cand.value === s.value'), 'radio 组内必须按 value 精确定位');

  // 纯逻辑实测：复现快照→重建→回填，确认非首个 radio 的选择被保住
  const typeKey = (t) => (t === 'text' || t === 'password' ? 'textish' : t);
  const oldRadios = [
    { id: '', name: 'conn-onboard-pid', type: 'radio', checked: false, value: '10001' },
    { id: '', name: 'conn-onboard-pid', type: 'radio', checked: true, value: '10002' },
    { id: '', name: 'conn-onboard-pid', type: 'radio', checked: false, value: '10003' }
  ];
  const fields = oldRadios.map((el) => ({
    id: el.id, name: el.name, type: el.type, checked: el.checked, value: el.value
  }));
  const freshRadios = [
    { id: '', name: 'conn-onboard-pid', type: 'radio', checked: true, value: '10001' },
    { id: '', name: 'conn-onboard-pid', type: 'radio', checked: false, value: '10002' },
    { id: '', name: 'conn-onboard-pid', type: 'radio', checked: false, value: '10003' }
  ];
  const byKey = new Map();
  const byName = new Map();
  freshRadios.forEach((el) => {
    if (el.id) byKey.set(`#${el.id}`, el);
    if (el.name) {
      if (!byName.has(el.name)) byName.set(el.name, []);
      byName.get(el.name).push(el);
      if (!byKey.has(`@${el.name}`)) byKey.set(`@${el.name}`, el);
    }
  });
  fields.forEach((s) => {
    let el = null;
    if (s.id) el = byKey.get(`#${s.id}`) || null;
    else if ((s.type === 'checkbox' || s.type === 'radio') && s.name && byName.has(s.name)) {
      el = byName.get(s.name).find((cand) => cand.value === s.value) || null;
    } else if (s.name) el = byKey.get(`@${s.name}`) || null;
    if (!el || typeKey(el.type) !== typeKey(s.type)) return;
    if (s.type === 'checkbox' || s.type === 'radio') el.checked = s.checked;
  });
  const chosen = freshRadios.filter((r) => r.checked).map((r) => r.value);
  assert.deepEqual(chosen, ['10002'], '重绘后应仍选中用户选的第 2 个号码');
});

test('白名单开关：在途状态按会话 key 分别记录/清理，两群并发不串台', () => {
  const src = read('14-chrome.js');
  const decl = slice(src, 'var suAllowPending', '/* 统一的 patch 提交口');
  assert.ok(decl.includes('new Map()'), '在途状态必须是按 key 索引的 Map，不能是全局单值');

  const change = slice(src, "t.id === 'su-allow'", "// r35：#su-tier");
  assert.ok(change.includes('suAllowPending.set(pendingKey, { value: on, seq: mySeq })'), '点击时按 key 记 {value,seq}');
  assert.ok(change.includes('suAllowPending.delete(pendingKey)'), '回包时只清该 key 的槽');

  const render = slice(src, '在途 su-allow 按用户刚点的目标值校正', '}');
  assert.ok(render.includes('suAllowPending.has(key)')
    && render.includes('suAllowPending.get(key)'),
    '渲染按当前会话 key 取值，不能读全局单值');

  // 纯逻辑实测：A、B 两群同时在途，A 先回包不影响 B 的勾选校正
  const pending = new Map();
  pending.set('group:A', true);
  pending.set('group:B', true);
  pending.delete('group:A');            // A 回包先到
  assert.equal(pending.has('group:A'), false);
  assert.equal(pending.get('group:B'), true, 'A 回包不能清掉 B 的在途保护');
});

test('市场安装：pending 成功时按钮离线也重画列表，不停在「安装中…」', () => {
  const src = read('16-market.js');
  const pending = slice(src, 'if (r?.pending) {', "// ③' 兼容性回执");
  assert.ok(pending.includes('if (!btn.isConnected)'), 'pending 分支要判断按钮是否已离线');
  const block = slice(pending, 'if (!btn.isConnected)', '直接跳到 harness');
  assert.ok(block.includes('renderMarketList(kind, { keepScrollTop: keepTop })'), '离线时必须重画列表恢复真实按钮态');
  assert.ok(block.includes('listEl.scrollTop = keepTop'), '重画要保住滚动位置');
});

test('弹窗：保存在途按 Esc 被挡后记下关闭请求，保存收尾时兑现（不会永久关不掉）', () => {
  const modals = read('08-modals.js');
  const req = slice(modals, 'const requestClose = async', "overlay.__requestClose = requestClose;");
  assert.ok(req.includes('overlay.__blockClose === true'), 'requestClose 要识别关闭闸');
  assert.ok(req.includes('overlay.__closeRequested = true'), '被挡时记下关闭请求，而不是置 __closing 卡死');
  // 被挡分支必须在 __closing=true 之前，否则依旧卡死
  const blockedAt = req.indexOf('overlay.__closeRequested = true');
  const closingAt = req.indexOf('__closing = true');
  assert.ok(blockedAt >= 0 && blockedAt < closingAt, '关闭闸判断必须早于 __closing=true');

  const fb = read('10-feedback.js');
  const fin = slice(fb, '} finally {', 'renderLeft();');
  assert.ok(fin.includes('overlay.__blockClose = false'), '收尾先放开关闭闸');
  assert.ok(fin.includes('if (overlay.__closeRequested)'), '收尾要兑现挂起的关闭请求');
});

test('白名单：串行队列基于最新 config 重算，并发切换不丢群（lost-update）', () => {
  const src = read('14-chrome.js');
  const fn = slice(src, 'function setAllowState(', '// r35：setGroupTier');
  assert.ok(fn.includes('suAllowChain.then'), '保存必须进串行队列，不能并发直接发');
  assert.ok(fn.includes('var c = cfgNow();'), '必须在队列执行时才读最新 config，不能用点击时快照');
  assert.ok(fn.includes('chatKeyAtClick'), '会话 key 要用点击时快照，不受执行时 setupChat 变化影响');
  // 失败不能阻塞队列
  assert.ok(fn.includes('suAllowChain = job.catch'), '失败请求不能卡住后续保存');
});

test('白名单：在途槽带请求序号，同会话快速连点旧回包不误清新请求', () => {
  const src = read('14-chrome.js');
  assert.ok(src.includes('var suAllowSeq = 0;'), '需要单调递增的请求序号');
  const click = slice(src, "t.id === 'su-allow'", '// r35：#su-tier');
  assert.ok(click.includes('var mySeq = ++suAllowSeq'), '每次点击分配新序号');
  assert.ok(click.includes('cur.seq === mySeq'), '回包只清自己序号对应的槽');
  assert.ok(click.includes('cur2.seq === mySeq'), '失败分支同样按序号清槽');
  const render = slice(src, '在途 su-allow 按用户刚点的目标值校正', '}');
  assert.ok(render.includes('.value'), '渲染读的是 {value,seq} 对象的 value');
});
