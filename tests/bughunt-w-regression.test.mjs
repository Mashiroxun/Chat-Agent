// 2026-11-27 BUGHUNT-W1~W5 真实 bug 回归测试（19 条确定项）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { capPromptToBudget } from '../src/prompt.js';

const read = (p) => fs.readFileSync(p, 'utf8');

// ── W5 文案一致性（P1）─────────────────────────────────────────────────
test('W5-1：UI/注释与 cacheWarm 默认开启一致（不再误导"默认关闭"）', () => {
  const ui = read('ui/app/06-settings-render.js');
  assert.ok(!ui.includes('默认关闭，<b>不确定就别开</b>'), '不得再说默认关闭');
  assert.ok(ui.includes('默认开启'), '须如实说明默认开启');
  const cfg = read('src/config.js');
  assert.ok(cfg.includes('当前默认开启'), 'config 注释须同步');
  assert.ok(cfg.includes('enabled: true'), '默认值确实开启');
});

// ── W1 上下文构建 ──────────────────────────────────────────────────────
test('W1-1：4 档"全部响应"优先于拍一拍，不被腰斩到 atCount', () => {
  const p = read('src/prompt.js');
  const tier4 = p.indexOf('if (tier >= 4)');
  const poke = p.indexOf('const pokeMe =');
  assert.ok(tier4 >= 0 && tier4 < poke, '4 档判定须在 poke 之前');
});

test('W1-2：capPromptToBudget 省略提示语算进预算且不超', () => {
  const head = '【前缀】';
  const section = '\n\n【过去状态】段头说明\n' +
    Array.from({ length: 30 }, (_, i) => `历史消息_${i}_${'y'.repeat(30)}`).join('\n');
  const out = capPromptToBudget(head + section + '\n\n【本次唤醒】最新', 600);
  assert.ok(out.length <= 600, `结果不得超预算（实际 ${out.length}）`);
  assert.match(out, /已省略较早的/, '须有省略提示');
});

test('W1-3：systemPromptOverride 占位符不链式二次替换', () => {
  const p = read('src/prompt.js');
  assert.ok(p.includes("override.replace(/\\{(?:botName|roleText|participation)\\}/g"), '须单次正则替换');
  assert.equal(p.includes(".replaceAll('{botName}'"), false, '不得再链式 replaceAll');
});

// ── W2 配置合并 ────────────────────────────────────────────────────────
test('W2-1：stripDerivedFlags 正则允许下划线（hasApi_key 剥得掉）', () => {
  const c = read('src/config.js');
  assert.ok(c.includes('/^has[A-Z][A-Za-z0-9_]*$/'), '须含下划线');
});

test('W2-2：importFromDsh 用 __replace__ 清掉失效 Key', () => {
  const p = read('src/providers.js');
  const seg = p.slice(p.indexOf('updateConfig({\n    providers: { __replace__'), p.indexOf('updateConfig({\n    providers: { __replace__') + 200);
  assert.ok(seg.includes('dshProviderKeys: { __replace__'), '须整体替换 Key 表');
});

test('W2-3：console token 豁免按层级而非拼接字符串', () => {
  const a = read('src/app.js');
  assert.ok(a.includes("prefix === 'server' && key === 'token'"), '按层级豁免');
});

// ── W3 进程管理 ────────────────────────────────────────────────────────
test('W3-1：waitForPidExit 不把 EPERM 当已退出', () => {
  const s = read('electron/self-update-apply.js');
  const seg = s.slice(s.indexOf('export async function waitForPidExit'), s.indexOf('export async function waitForPidExit') + 500);
  assert.ok(seg.includes("error?.code === 'EPERM'"), 'EPERM 须继续等待');
  assert.ok(!seg.includes('catch { return true; }'), '不得 catch-all 当作退出');
});

test('W3-2：protocol stop 不只看退出码，复核 pid 存活', () => {
  const s = read('src/protocol-launcher.js');
  const seg = s.slice(s.indexOf('不能只看 taskkill 退出码'), s.indexOf('不能只看 taskkill 退出码') + 400);
  assert.match(seg, /process\.kill\(pid, 0\)/, '须复核 pid');
  assert.match(seg, /EPERM/, 'EPERM 按存活处理');
});

test('W3-3：explorer spawn 挂 error 监听，不崩进程', () => {
  const b = read('src/routes/bundle.js');
  assert.ok(b.includes("child.once('error'"), '须监听 error');
  assert.equal(b.includes("spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore' }).unref();"), false, '不得再裸 spawn');
});

test('W3-4：taskkill 改异步 spawn，不阻塞事件循环', () => {
  const q = read('src/qq-portable.js');
  const seg = q.slice(q.indexOf('BUGHUNT-W3 BUG-4'), q.indexOf('BUGHUNT-W3 BUG-4') + 300);
  assert.ok(seg.includes('await new Promise'), '须异步等待');
  assert.ok(!seg.includes('spawnSyncModule('), '不得再用 spawnSync');
});

test('W3-5：extractZip 有超时且可取消', () => {
  const s = read('src/self-update.js');
  const seg = s.slice(s.indexOf('function extractZip'), s.indexOf('function extractZip') + 500);
  assert.ok(seg.includes('timeout:'), '须设超时');
  assert.ok(s.includes('export function cancelExtract()'), '须能取消');
});

// ── W4 身份判定 ────────────────────────────────────────────────────────
test('W4-1：owner-identity 读 atSelf（与生产写入口径一致）', () => {
  const p = read('plugins/owner-identity/index.js');
  assert.ok(p.includes('m.atSelf === true'), '须认 atSelf');
});

test('W4-2：权威发言人标签剥掉名字里伪造的 QQ 标记', () => {
  const p = read('src/prompt.js');
  const seg = p.slice(p.indexOf('export function sanitizeCapabilitySpeaker'), p.indexOf('export function sanitizeCapabilitySpeaker') + 700);
  assert.ok(seg.includes('replace(/\\(QQ:\\d+\\)\\s*/g'), '须剥掉所有假 QQ 标记');
});

test('W4-3：inline-at 名字自带 (QQ:…) 被剥掉再规范化', () => {
  const p = read('plugins/speaker-identity/index.js');
  assert.ok(p.includes("replace(/\\(QQ:\\d+\\)\\s*/g, '').trim()"), '须剥离名字里的 QQ 标记');
});
