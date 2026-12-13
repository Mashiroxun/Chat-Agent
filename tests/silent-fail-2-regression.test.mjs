// 2026-11-29 静默失败专项（第三批）回归测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(p, 'utf8');

// ── S2-1：去重窗口默认值与迁移 ────────────────────────────────────────
test('S2-1 去重窗口默认 30 秒，且老配置 8000 会迁移', () => {
  const cfg = read('src/config.js');
  assert.ok(/dedupeWindowMs:\s*30000/.test(cfg), '默认必须是 30000（sender.js 的兜底走不到）');
  assert.ok(cfg.includes('dedupeWindowMsMigrated'), '须有老默认迁移标记');
  assert.ok(cfg.includes('=== 8000) snd.dedupeWindowMs = 30000'), '须把旧默认 8000 迁到 30000');
});

// ── S2-2：api() 统一拦截 saved:false ──────────────────────────────────
test('S2-2 api() 对 saved:false 如实提示', () => {
  const s = read('ui/app/00-core.js');
  assert.ok(s.includes("data.saved === false && data.warning"), '须拦截 saved:false');
  assert.ok(s.includes('_lastUnsavedHint'), '须节流避免反复弹');
});

// ── S2-3：提醒被去重不得标记已触发 ────────────────────────────────────
test('S2-3 提醒 deduped 时抛出（不 markFired）', () => {
  const s = read('src/orchestrator.js');
  const at = s.indexOf('提醒因与近期发送内容相同被去重跳过');
  assert.ok(at > 0, '须抛错');
  const seg = s.slice(at, at + 260);
  assert.ok(seg.includes('reminderDeduped = true') && seg.includes('throw dedupedErr'), '整条都命中去重时须抛出（带 reminderDeduped），不得正常返回');
  // 2026-12-05：判据必须是"**全部**命中去重"。旧判据 `some`（有一片命中就判跳过）会让
  //   多片提醒在某片失败后重试永不收敛 —— 每 2 分钟整条重发直到重启（行为级用例见
  //   tests/reminder-retry-20261205.test.mjs）。
  assert.ok(s.includes('receipts.every((s) => s?.deduped === true)'), '去重判据须为 every（全部命中）');
  assert.ok(!s.includes('result?.sent?.some((s) => s?.deduped)'), '不得再用 some（部分命中即判跳过）');
});

// ── S2-4：人设市场渲染异常不锁死 loading ──────────────────────────────
test('S2-4 人设市场 renderPersonaShell 受 try 保护', () => {
  const s = read('ui/app/17-persona-market.js');
  assert.ok(s.includes('try { renderPersonaShell(); } catch'), '渲染须在 try 内并复位 loading');
});

// ── S2-5/6：两处静默吞操作 ────────────────────────────────────────────
test('S2-5 唤醒按钮检查 ok:false', () => {
  const s = read('ui/app/04-archive-usage.js');
  assert.ok(s.includes("if (r?.ok === false) throw new Error('该会话正在运行或启动中"), '须检查并提示');
});

test('S2-6 人设「使用」连点给提示', () => {
  const s = read('ui/app/19-personas.js');
  const at = s.indexOf('async function personaUseInstalled');
  const seg = s.slice(at, at + 400);
  assert.ok(seg.includes('上一次切换还在处理中'), '须提示');
});

// ── S2-8：白名单外提醒留原因 ──────────────────────────────────────────
test('S2-8 白名单外提醒标记 firedReason', () => {
  const r = read('src/reminders.js');
  assert.ok(r.includes('markFired(id, reason = '), 'markFired 须支持原因');
  const o = read('src/orchestrator.js');
  assert.ok(o.includes('reminderSkipped'), '须抛 skipped 并带原因');
});

// ── SILENT-3：市场发布与删印象 ────────────────────────────────────────
test('SILENT-3-1 市场发布：非 JSON 不算成功', () => {
  const s = read('src/market.js');
  assert.ok(s.includes('服务器返回了无法解析的内容'), '须拒绝不可解析响应');
  assert.ok(s.includes('data.ok === false'), '须拒绝 ok:false');
});

test('SILENT-3-3 删印象写盘失败如实告知', () => {
  const s = read('src/memory.js');
  const at = s.indexOf('remove(chatKey, category');
  const seg = s.slice(at, at + 900);
  assert.ok(seg.includes('persistFailed'), '须记录写盘失败');
  const tail = s.slice(at, at + 12000);
  assert.ok(tail.includes('return { ok: false, removed, error:'), '须返回 ok:false');
});

// ── SILENT-4：统计与屏蔽 ──────────────────────────────────────────────
test('SILENT-4-1 不把采样当"从未发言"', () => {
  const o = read('src/orchestrator.js');
  assert.ok(o.includes('this.store.recent(chatKey, { limit: 500 }).filter((m) => m.self)'), '窗口须放大');
  const p = read('src/prompt.js');
  assert.ok(!p.includes("'你最近没有发过言'"), '不得绝对断言');
});

test('SILENT-4-4 触发批也过滤屏蔽名单', () => {
  const s = read('src/prompt.js');
  assert.ok(s.includes('getGlobalBlocklist()'), '触发批须过滤全局屏蔽');
  assert.match(s, /export function filterVisibleTriggerEntries/, '过滤口径要抽成唯一入口');
  const at = s.indexOf('export function buildTriggerBlock');
  const seg = s.slice(at, at + 2200);
  assert.ok(seg.includes('filterVisibleTriggerEntries(triggerEntries'), 'buildTriggerBlock 必须走同一过滤');
  const o = read('src/orchestrator.js');
  assert.match(o, /filterVisibleTriggerEntries\(triggerEntries, \{ chatKey \}\)/, '档位判定前也必须过滤');
});

// ── SILENT-1：截断告知 ────────────────────────────────────────────────
test('SILENT-1 T1 记忆注入截断留标记 + 每人隐藏条数', () => {
  const c = read('src/memory-prompt-cache.js');
  assert.ok(c.includes('以上为节选'), '硬切须留标记');
  const m = read('src/memory.js');
  assert.ok(m.includes('条较早印象未列出'), '每人截断须告知');
});

test('SILENT-1 T3 get_chats 报真实总数', () => {
  const s = read('src/tools.js');
  assert.ok(s.includes('total: visible.length'), '须给总数');
  assert.ok(s.includes('truncated: true'), '须标记截断');
});

test('SILENT-1 T4 UI 显示印象截断', () => {
  const s = read('ui/app/05-memory-settings.js');
  assert.ok(s.includes('r?.truncated'), '须消费 truncated');
});

// ── SILENT-5：读失败自愈 ──────────────────────────────────────────────
test('SILENT-5 S1 整理写回失败不按成功契约取字段', () => {
  const s = read('src/orchestrator.js');
  assert.ok(s.includes("if (next.ok === false) {"), '须先判 ok:false');
});

test('SILENT-5 S2 读失败 15 秒探测自愈（时钟回拨安全）', () => {
  const s = read('src/memory.js');
  assert.ok(s.includes('expiredSince(at, 15000)'), '须有探测周期，且未来时间戳按已过期处理');
  assert.ok(!s.includes('Date.now() - at > 15000'), '裸减法在时钟回拨后永不探测');
  assert.ok(s.includes('READ_FAILED_FILES.delete(failedPath)'), '探测成功须解除');
});
