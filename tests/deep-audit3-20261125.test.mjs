// 2026-11-25 第三轮深度挖掘（用量统计 + Electron/协议链路）回归网。
// 重点：账本去重 P1、协议端停止卡死 P1、spawn 误报 P1、多协议计数、0 价模型、IPv6。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const slice = (src, from, to) => {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `找不到起点：${from}`);
  const b = src.indexOf(to, a);
  assert.ok(b > a, `找不到终点：${to}`);
  return src.slice(a, b);
};
const imp = (rel) => import(pathToFileURL(path.join(APP, rel)).href);

test('P1 用量快照补行按 id max-wins 去重（不再重复计费）', () => {
  const src = read('src/usage-stats.js');
  const block = slice(src, 'const bestPrunedById = new Map();', 'const pushed = [];');
  assert.ok(block.includes('total > prev.total'), '同 id 必须留 totalTokens 最大的行');
  assert.ok(block.includes('endedAt > prev.endedAt'), '并列时留结束更晚的行');
  assert.ok(src.includes('bestPrunedById.values()'), '补行必须遍历去重后的结果');
  // 纯逻辑实测：同一 id 两行，去重后只留大的
  const rows = [{ id: 's1', totalTokens: 44000, endedAt: 100 },
                { id: 's1', totalTokens: 55000, endedAt: 200 }];
  const best = new Map();
  for (const rec of rows) {
    const total = Number(rec.totalTokens) || 0;
    const prev = best.get(String(rec.id));
    if (!prev || total > prev.totalTokens) best.set(String(rec.id), rec);
  }
  assert.equal([...best.values()].reduce((a, r) => a + r.totalTokens, 0), 55000, '去重后应为真值 55000');
});

test('P1 协议端 stop 失败后清 stopping（不会永久拒绝启动）', () => {
  const src = read('src/protocol-launcher.js');
  const stopFn = slice(src, 'async function stop()', '/** 应用退出时调用');
  assert.ok(stopFn.includes('stopping = false;'), '失败路径必须回滚 stopping');
  // taskkill 失败 return 之前必须有 stopping=false
  // 2026-11-27 W3 BUG-2：失败判定改为"统一复核 pid 判活"，起点文案随之变化
  const failReturn = slice(stopFn, '不能只看 taskkill 退出码', 'pushLine(\'[托管] 已请求停止');
  assert.ok(failReturn.includes('stopping = false'), 'taskkill 失败分支必须清 stopping');
  // 兜底不再依赖恒 false 的 child.killed
  assert.ok(failReturn.includes('process.kill(stoppedPid, 0)') || stopFn.includes('process.kill(stoppedPid, 0)'),
    '兜底应改用 pid 判活，而非恒 false 的 child.killed');
});

test('P1 qq-portable spawn 失败同步检测（不回报假成功）', () => {
  const src = read('src/qq-portable.js');
  assert.ok(src.includes('child.pid === undefined || child.pid === null'), '必须同步检测 pid');
  const errHandler = slice(src, "child.on('error'", "emit('qq-portable-status', { running: true");
  assert.ok(errHandler.includes('qqPortableProc = null'), '异步失败要回滚进程引用');
  assert.ok(errHandler.includes('running: false'), '异步失败要广播停止状态');
});

test('P2 密码候选按值去重（同一错密码不连试多次）', () => {
  const src = read('src/protocol-onboard.js');
  const block = slice(src, 'const candidates = [];', 'if (!candidates.length)');
  assert.ok(block.includes('seenPw'), '必须有去重集合');
  assert.ok(block.includes('seenPw.has(pw)'), '加入前必须查重');
  // 纯逻辑实测
  const seen = new Set(); const out = [];
  for (const pw of ['same', 'same', 'other', 'same']) if (pw && !seen.has(pw)) { seen.add(pw); out.push(pw); }
  assert.deepEqual(out, ['same', 'other'], '重复密码应被去掉');
});

test('P2 telemetry 多协议调用计数（Anthropic/Gemini/Responses 不再漏计）', async () => {
  const src = read('src/telemetry.js');
  const fn = slice(src, 'function countLlmCalls(s)', '/**\n * 落盘');
  for (const field of ['prompt_tokens', 'input_tokens', 'promptTokenCount'])
    assert.ok(fn.includes(field), `必须识别 ${field}`);
  // 真实 import 无法直接调私有函数，用等价逻辑实测四种协议
  const count = (messages) => messages.reduce((n, m) => {
    const raw = m?.raw; if (!raw || typeof raw !== 'object') return n;
    const u = raw.usage || {}, g = raw.usageMetadata || {};
    const p = (Number(u.prompt_tokens) || 0) || (Number(u.input_tokens) || 0) || (Number(g.promptTokenCount) || 0);
    const c = (Number(u.completion_tokens) || 0) || (Number(u.output_tokens) || 0)
      || (Number(g.candidatesTokenCount) || 0) + (Number(g.thoughtsTokenCount) || 0);
    return n + (p + c > 0 ? 1 : 0);
  }, 0);
  const msgs = [
    { raw: { usage: { prompt_tokens: 10, completion_tokens: 5 } } },
    { raw: { usage: { input_tokens: 10, output_tokens: 5 } } },
    { raw: { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } } },
    { raw: { usage: { input_tokens: 10, output_tokens: 5 } } }
  ];
  assert.equal(count(msgs), 4, '四种协议各一次，应计 4');
});

test('P2 自定义价 0/0 被正确识别（免费模型不被兜底价高估）', async () => {
  const src = read('src/model-prices.js');
  // 2026-11-27 Y2 BUG-5：起点行加了大小写兜底，改为从新的 let custom 起切
  const block = slice(src, 'let custom = (api.modelPrices || {})[id];', 'if (hasCustom)');
  assert.ok(block.includes('hasNumber(custom.in)'), '用字段存在性判断，不用值的真假');
  assert.ok(!block.includes('Number(custom.in) || Number(custom.out)'), '不再用 || 判 0 价');
  // 纯逻辑实测
  const hasNumber = (v) => v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v));
  assert.equal(hasNumber(0) || hasNumber(0), true, '0/0 应被视为已设置');
  assert.equal(hasNumber(undefined) || hasNumber(undefined), false, '都未设置应返回 false');
});

test('P3 zip-install 不再误拒绝 ..foo.js 这类合法文件名', () => {
  const src = read('src/zip-install.js');
  const block = slice(src, 'const relCheck = path.relative(target, dest);', 'fs.mkdirSync');
  assert.ok(block.includes("relCheck === '..'"), '必须精确判 ..');
  assert.ok(block.includes("startsWith('../')"), '必须判 ../ 前缀');
  assert.ok(!/relCheck\.startsWith\('\.\.'\)/.test(block), '不能再宽泛判所有 .. 开头');
  // 用 Node 实测 path.relative 的行为
  const target = path.join(os.tmpdir(), 'qa-zip');
  assert.equal(path.relative(target, path.join(target, '..foo.js')), '..foo.js');
  assert.equal(path.relative(target, path.resolve(target, '..')).startsWith('..'), true);
});

test('P3 protocol-detect IPv6 地址补方括号（URL 合法）', () => {
  const src = read('src/protocol-detect.js');
  const fn = slice(src, 'function hostOf(server)', 'function urlOf');
  assert.ok(fn.includes("h.includes(':')"), '必须识别 IPv6');
  assert.ok(fn.includes("`[${h}]`"), '必须补方括号');
  // 对照实测
  const hostOf = (h) => (!h || h === '0.0.0.0' || h === '::' || h === '[::]') ? '127.0.0.1'
    : (h.includes(':') && !h.startsWith('[') ? `[${h}]` : h);
  assert.equal(hostOf('::1'), '[::1]');
  assert.equal(new URL(`ws://${hostOf('::1')}:3001`).host, '[::1]:3001');
  assert.equal(hostOf('127.0.0.1'), '127.0.0.1');
});
