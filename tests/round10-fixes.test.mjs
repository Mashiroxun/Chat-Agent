/**
 * 第十轮深度审查修复的回归测试（2026-11-17）。
 * 覆盖：fix 批准票据泄漏、mem-layered 小时块新碎片丢失 / 记账漂移、
 *       media-download 吞错、sticker 定时器泄漏与模糊写盘、account-pool 冷却续期。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const imp = (rel) => pathToFileURL(path.join(APP, rel)).href;

function runChild(body, env = {}) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', body], {
    cwd: APP, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30000
  });
  if (r.status !== 0) throw new Error((r.stderr || '') + '\nEXIT ' + r.status + '\nOUT ' + (r.stdout || ''));
  return r.stdout.trim();
}

// ── 1. fix：批准票据绝不越过 HTTP 边界；apply 强制 approve 现签 ────────

test('fix.detail/create/apply失败/rollback 均不回传明文票据，且 apply 强制 issuedAt', async () => {
  const fix = src('src/harness/fix/index.js');
  const route = src('src/routes/fix.js');
  // 脱敏函数存在且把 token 置空
  assert.match(fix, /function publicRecord\(rec\)[\s\S]*?token:\s*''/, '存在 publicRecord 脱敏');
  // detail 与 create 走脱敏
  assert.match(fix, /ok: true, record: publicRecord\(rec\), summary: summarize\(rec\),\s*\n\s*preview:/, 'detail 脱敏');
  assert.match(fix, /fixId: id, record: publicRecord\(rec\)/, 'create 脱敏');
  // 失败/回滚分支不再回传 approvalToken（用 return 行的精确上下文）
  assert.match(fix, /return \{ ok: false, error: r\.error, applied: staged, retryable: true, reapproved: true \};/, 'apply 失败不回传票据');
  // 用下一 handler 作为边界，整段校验（不固定字符窗口，避免 return 在窗口外导致假通过）
  const rbStart = fix.indexOf("'fix.rollback'");
  const rbEnd = fix.indexOf("'fix.discard'", rbStart);
  assert.ok(rbStart > 0 && rbEnd > rbStart, '定位到 rollback 区块');
  const rb = fix.slice(rbStart, rbEnd);
  assert.match(rb, /return \{ ok: true, fixId, \.\.\.out \};/, 'rollback return 无票据字段');
  assert.doesNotMatch(rb, /approvalToken: rec\.approval\.token/, 'rollback 区块不回传票据');
  // apply 强制 issuedAt 存在
  assert.match(fix, /if \(!Number\(rec\.approval\.issuedAt\)\)[\s\S]{0,120}code: 403/, 'apply 拒绝无签发时间的票据');
  // 路由层纵深脱敏：旧断言只查函数存在 + 出现在调用里，把函数体改成 `return payload`
  // 仍绿。改为真实调用导出的纯函数，断言 token 确实被清空、其它字段保持不变。
  const { stripApprovalToken } = await import(imp('src/routes/fix.js'));
  const stripped = stripApprovalToken({
    available: true,
    record: { id: 'f1', approval: { token: 'SECRET-TOKEN', consumed: false } },
    summary: 'ok'
  });
  assert.equal(stripped.record.approval.token, '', '明文票据必须被清空');
  assert.equal(stripped.record.approval.consumed, false, '其它字段不变');
  assert.equal(stripped.record.id, 'f1', 'record 其它字段不变');
  assert.equal(stripped.available, true, 'payload 外层字段不变');
  assert.equal(stripped.summary, 'ok');
  assert.equal(stripApprovalToken(null), null, 'null 原样返回');
  // detail/propose 路由确实调用了它（避免函数存在但没接上）
  assert.match(route, /stripApprovalToken\(\{ available: true, \.\.\.\(provs\[0\]\.fn\(\{ fixId \}\) \|\| \{\}\) \}\)/, 'detail 路由脱敏');
  // 只有 approve 一处仍显式回传 approvalToken（approve 定义到 quote 之间距离较长，放宽窗口）
  const approveBlk = fix.slice(fix.indexOf("'fix.approve'"), fix.indexOf("'fix.apply'"));
  assert.match(approveBlk, /approvalToken: rec\.approval\.token/, 'approve 仍签发票据');
});

// ── 2. mem-layered：注入记账只汇总保留段 ──────────────────────────────

test('clipParts 返回 kept 索引，buildInject 只汇总保留段记账', () => {
  const idx = src('plugins/mem-layered/index.js');
  assert.match(idx, /function clipParts\(parts, s\)[\s\S]*?return \{ text: joined, kept: parts\.map\(\(_, i\) => i\) \}/, '不裁剪时回传全部索引');
  assert.match(idx, /return \{ text, kept: head \? \[0, \.\.\.keptIdx\] : keptIdx \}/, '裁剪时回传保留索引');
  // buildInject 依据 kept 汇总，不再在 push 段时无条件累加
  assert.match(idx, /const clipped = clipParts\(parts, s\);\s*\n\s*const kept = clipped\.kept;/, 'buildInject 用 kept 汇总');
  assert.match(idx, /for \(const idx of kept\) \{[\s\S]{0,600}replayChunkIds\.push\(\.\.\.led\.replayChunkIds\)/, '按保留段汇总记账');
});

test('consolidate：pending 条目优先用自带 block，磁盘扫描跳过 pending id', () => {
  const c = src('plugins/mem-layered/lib/consolidate.js');
  assert.match(c, /const pendingIds = new Set\(\);[\s\S]{0,300}pendingIds\.add\(e\.id\)/, '记录 pending id');
  assert.match(c, /if \(pendingIds\.has\(id\)\) continue;/, '磁盘扫描跳过 pending id');
  assert.match(c, /const block = entry\.block \|\| this\.store\.readBlock\(chatKey, id\);/, 'pending 优先用自带 block');
});

// ── 3. media-download：吞错返回必须被检查 ────────────────────────────

test('bili/douyin 下载调用点检查 res.ok，真实错误可透传', () => {
  const bili = src('plugins/media-download/bili.js');
  const douyin = src('plugins/media-download/douyin.js');
  const biliCall = bili.slice(bili.indexOf('const res = await safeFetchToFile'), bili.indexOf('const res = await safeFetchToFile') + 400);
  assert.match(biliCall, /if \(!res\.ok\) throw new Error\(res\.error/, 'bili 检查 ok');
  const dyCall = douyin.slice(douyin.indexOf('const res = await safeFetchToFile'), douyin.indexOf('const res = await safeFetchToFile') + 700);
  assert.match(dyCall, /if \(!res\.ok\) throw new Error\(res\.error/, 'douyin 检查 ok');
  assert.match(dyCall, /const \{ bytes, contentType \} = res;/, 'douyin 在 ok 检查后再解构');
});

// ── 4. sticker：定时器幂等 + 写盘精确匹配 ────────────────────────────

test('sticker.activate 重复激活不累积定时器', () => {
  const idx = src('plugins/sticker/index.js');
  const act = idx.slice(idx.indexOf('export function activate()'), idx.indexOf('export function deactivate()'));
  assert.match(act, /if \(timer\) \{ clearInterval\(timer\); timer = null; \}/, 'activate 开头清理旧 timer');
});

test('sticker 备注/使用次数写盘改用精确匹配', () => {
  const st = src('plugins/sticker/lib/stickers.js');
  for (const fn of ['applyStickerNote', 'markStickerUsed']) {
    const start = st.indexOf(`export function ${fn}(`);
    const block = st.slice(start, st.indexOf('\n}', start));
    assert.match(block, /findStickerExact\(list, id\)/, `${fn} 用精确匹配`);
    assert.doesNotMatch(block, /findSticker\(list, id\)/, `${fn} 不再用模糊匹配`);
  }
});

// ── 5. account-pool：非限流错误不续期冷却窗口（真实运行） ─────────────

test('account-pool 限流后并发超时不会延长冷却窗口', () => {
  const out = runChild(`
    const m = await import(${JSON.stringify(imp('plugins/account-pool/index.js'))});
    const api = {
      config: () => ({ cooldownMs: 60000, accounts: [{ id: 'a1', name: 'A', baseUrl: 'http://x', model: 'm', key: 'k', enabled: true }] }),
      log: () => {}
    };
    m.setup(api);
    const orig = Date.now;
    let t = 1000000;
    Date.now = () => t;
    try {
      m.internals.recordError('a1', true);           // t0 限流
      const at0 = m.internals.__accountView(api.config().accounts[0]);
      t += 5000;
      m.internals.recordError('a1', false);          // 冷却期内超时
      const at1 = m.internals.__accountView(api.config().accounts[0]);
      t += 56000;                                    // 距限流 61s，距最后错误 56s
      const at2 = m.internals.__accountView(api.config().accounts[0]);
      process.stdout.write(JSON.stringify({ c0: at0.coolingDown, c1: at1.coolingDown, c2: at2.coolingDown }));
    } finally { Date.now = orig; }
  `);
  const r = JSON.parse(out);
  assert.equal(r.c0, true, '限流后进入冷却');
  assert.equal(r.c1, true, '冷却期内仍在冷却');
  assert.equal(r.c2, false, '冷却应在限流后 60s 自然结束，不被 5s 后的超时续期');
});
