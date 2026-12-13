// 2026-12-06 审计修复回归：doctor 通配符 ReDoS、fix 数据路径、manifest 权限、
// partial commit/回滚、vScan 暂存区扫描、applyHunks 行号。
// 全部只写系统临时目录，不碰安装目录的真实 data。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { findFilesTool, grepTool } from '../src/harness/doctor/doctor-tools.js';
import { applyHunks, parseProposal } from '../src/harness/fix/prompt.js';
import { runProtocolGate, runVerifyPlan } from '../src/harness/fix/checks.js';
import { classify, resolveTarget, isUserDataPath, commit, rollback } from '../src/harness/fix/core.js';
import * as doctor from '../src/harness/doctor/index.js';
import * as fix from '../src/harness/fix/index.js';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-doctor-fix-20261206-'));
const APP = path.join(TMP, 'app');
const DATA = path.join(TMP, 'data');
const FIX_ROOT = path.join(DATA, 'plugin-data', 'self-fix');

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

test('doctor_find_files：超长/过多 * 被拒；大量 * 不阻塞（非回溯匹配）', () => {
  write(path.join(APP, 'src', `${'a'.repeat(40)}.js`), 'hello\n');
  const ctx = { appRoot: APP, dataRoot: DATA };

  const tooLong = findFilesTool(ctx, { pattern: 'a'.repeat(300) });
  assert.equal(tooLong.isError, true);
  assert.match(tooLong.content, /过长|上限/);

  const tooManyStars = findFilesTool(ctx, { pattern: `${'a*'.repeat(20)}z` });
  assert.equal(tooManyStars.isError, true);

  const started = Date.now();
  const slowPattern = findFilesTool(ctx, { pattern: '**********x' });
  assert.ok(!slowPattern.isError, String(slowPattern.content));
  assert.ok(Date.now() - started < 1000, '10 个 * 不应触发指数回溯');
});

test('doctor_grep：filter 的 * 同样不转成危险正则，且超限被拒', () => {
  write(path.join(APP, 'src', 'hello.js'), 'hello world\n');
  const ctx = { appRoot: APP, dataRoot: DATA };
  const started = Date.now();
  const r = grepTool(ctx, { kind: 'code', pattern: 'hello', filter: '**********x' });
  assert.ok(!r.isError, String(r.content));
  assert.ok(Date.now() - started < 1000, 'filter 不应触发指数回溯');
  const bad = grepTool(ctx, { kind: 'code', pattern: 'hello', filter: 'a'.repeat(300) });
  assert.equal(bad.isError, true);
});

test('fix core：data scope 只允许 plugin-data/<插件>/，内部目录为 L0', () => {
  assert.equal(classify('plugin-data/self-fix/fixes/x.json'), 'L0');
  assert.equal(classify('plugin-data/self-doctor/last-report.json'), 'L0');
  assert.equal(isUserDataPath('messages/group_1.json'), true);
  assert.equal(isUserDataPath('memory-v3/cards.json'), true);

  const root = path.join(DATA, 'plugin-data', 'self-fix');
  const safe = resolveTarget(root, APP, DATA, { scope: 'data', path: 'plugin-data/demo/data.json' });
  assert.equal(safe.ok, true, safe.error);
  for (const p of [
    'messages/group_1.json',
    'memory-v3/cards.json',
    'usage-daily.json',
    'config.json',
    'plugin-data/self-fix/fixes/x.json',
    'plugin-data/self-doctor/last-report.json'
  ]) {
    const r = resolveTarget(root, APP, DATA, { scope: 'data', path: p });
    assert.equal(r.ok, false, `${p} 必须被拒绝`);
  }
});

test('fix.prompt：target=config.json / 诊断文本里的 .. 路径不会进入 prompt', () => {
  write(path.join(DATA, 'config.json'), JSON.stringify({ apiKey: 'sk-abcdefghijklmnopqrstuvwx' }));
  write(path.join(APP, 'src', 'safe.js'), 'export const ok = 1;\n');
  fix.setup({
    config: () => ({ fixEnabled: true, allowCoreFiles: false }),
    log: () => {},
    appRoot: APP
  });

  const byTarget = fix.providers['fix.prompt']({
    target: { scope: 'data', file: 'config.json', line: 1 }
  });
  assert.equal(byTarget.ok, true);
  assert.equal(byTarget.files.length, 0, 'config.json 不能进入 prompt');
  assert.doesNotMatch(byTarget.user, /sk-abcdefghijklmnopqrstuvwx/);

  const byAnswer = fix.providers['fix.prompt']({
    answer: '请检查 src/../../data/config.json'
  });
  assert.equal(byAnswer.ok, true);
  assert.equal(byAnswer.files.length, 0, '诊断文本里的 .. 路径不能进入 prompt');
  assert.doesNotMatch(byAnswer.user, /sk-abcdefghijklmnopqrstuvwx/);
});

test('协议闸：plugin.json 新增 qq_raw/web_fetch 权限必须 block', () => {
  const rel = 'plugins/demo/plugin.json';
  write(path.join(APP, rel), JSON.stringify({ id: 'demo', permissions: [] }));
  const rec = {
    id: 'manifest-check',
    target: { file: rel },
    proposal: {
      rootCause: '测试', expectedEffect: '测试', rollback: '回滚',
      changes: [{
        scope: 'code', path: rel, intent: '测试',
        hunks: [{ from: 1, to: 1, replacement: JSON.stringify({ id: 'demo', permissions: ['qq_raw'] }) }]
      }],
      verifyPlan: [{ verifier: 'syntax' }, { verifier: 'protocol' }]
    }
  };
  const g = runProtocolGate(FIX_ROOT, APP, DATA, rec, { preview: true });
  assert.equal(g.passed, false);
  assert.ok(g.violations.some((v) => v.level === 'block' && /权限|permissions|qq_raw/i.test(v.title + v.detail)),
    JSON.stringify(g.violations));
});

test('fix.commit：合法 manifest 变更落地后再走 normalizeManifest', () => {
  const app = path.join(TMP, 'manifest-commit-app');
  const rel = 'plugins/demo/plugin.json';
  write(path.join(app, rel), JSON.stringify({ id: 'demo', name: 'Demo' }));
  fix.setup({
    config: () => ({ fixEnabled: true, allowCoreFiles: false }),
    log: () => {},
    appRoot: app
  });
  const made = fix.providers['fix.create']({
    target: { file: rel },
    proposal: {
      rootCause: '补名称', expectedEffect: '清单可加载', rollback: '还原名称',
      changes: [{
        scope: 'code', path: rel, intent: '补名称',
        hunks: [{ from: 1, to: 1, replacement: JSON.stringify({ id: 'demo', name: 'Demo 2' }) }]
      }],
      verifyPlan: [{ verifier: 'syntax' }, { verifier: 'protocol' }]
    }
  });
  assert.equal(made.ok, true, made.error);
  const ticket = fix.providers['fix.approve']({ fixId: made.fixId });
  assert.equal(ticket.ok, true, ticket.error);
  const applied = fix.providers['fix.apply']({ fixId: made.fixId, approvalToken: ticket.approvalToken });
  assert.equal(applied.ok, true, applied.error);
  const verified = fix.providers['fix.verify']({ fixId: made.fixId });
  assert.equal(verified.ok, true, verified.error);
  assert.equal(verified.verify.passed, true, JSON.stringify(verified.verify.items));
  const committed = fix.providers['fix.commit']({ fixId: made.fixId });
  assert.equal(committed.ok, true, committed.error);
});

test('applyHunks：非整数行号被归一化，重叠 hunk 必须拒绝而不是静默丢弃', () => {
  const p = parseProposal(JSON.stringify({
    rootCause: 'r', expectedEffect: 'e', rollback: 'b',
    changes: [{ scope: 'code', path: 'src/a.js', intent: 'i', hunks: [{ from: 2.5, to: 2.9, replacement: 'B' }] }],
    verifyPlan: []
  }));
  assert.equal(p.ok, true);
  assert.equal(p.proposal.changes[0].hunks[0].from, 2);
  assert.equal(p.proposal.changes[0].hunks[0].to, 2);
  assert.equal(applyHunks('a\nb\nc\nd\n', p.proposal.changes[0].hunks), 'a\nB\nc\nd\n');
  assert.throws(() => applyHunks('a\nb\nc\n', [
    { from: 1, to: 2, replacement: 'X' },
    { from: 2, to: 3, replacement: 'Y' }
  ]), /重叠/);
});

test('vScan：扫描沙箱副本，新增 warning 判 fail', () => {
  write(path.join(APP, 'src', 'scan-target.js'), 'export const ok = 1;\n');
  const sb = path.join(TMP, 'sandbox', 'code');
  write(path.join(sb, 'src', 'scan-target.js'), 'try {} catch {}\nexport const ok = 1;\n');
  const rec = {
    id: 'scan-check',
    proposal: { changes: [{ scope: 'code', path: 'src/scan-target.js' }] }
  };
  const res = runVerifyPlan(FIX_ROOT, APP, DATA, rec, {
    appRoot: APP, sandbox: path.join(TMP, 'sandbox'), timeoutSec: 10
  });
  assert.equal(res.items.length, 0, 'verifyPlan 为空时不应有 scan 项');

  rec.proposal.verifyPlan = [{ verifier: 'scan' }];
  const res2 = runVerifyPlan(FIX_ROOT, APP, DATA, rec, {
    appRoot: APP, sandbox: path.join(TMP, 'sandbox'), timeoutSec: 10
  });
  const scan = res2.items.find((i) => i.verifier === 'scan');
  assert.ok(scan, JSON.stringify(res2.items));
  assert.equal(scan.status, 'fail', JSON.stringify(scan));
  assert.match(scan.detail, /empty-catch|新增/);
});

test('doctor 导出 activate，重扫后可重新挂定时器', () => {
  assert.equal(typeof doctor.activate, 'function');
  assert.equal(typeof doctor.deactivate, 'function');
});

test('rollback：只处理 written，未写入的计划新文件不能被删', () => {
  const app = path.join(TMP, 'partial-app');
  const data = path.join(TMP, 'partial-data');
  const root = path.join(data, 'plugin-data', 'self-fix');
  const a = 'src/written.js';
  const b = 'src/not-written.js';
  write(path.join(app, a), 'written');
  write(path.join(app, b), 'kept by someone else');
  const rec = {
    id: 'partial-check',
    status: 'verified',
    proposal: { changes: [] },
    snapshot: {
      files: [
        { scope: 'code', path: a, isNew: true },
        { scope: 'code', path: b, isNew: true }
      ],
      written: [{ scope: 'code', path: a, isNew: true }],
      partial: true
    }
  };
  const rb = rollback(root, rec.id, app, data, rec);
  assert.equal(rb.ok, true, rb.error);
  assert.deepEqual(rb.removed, [a]);
  assert.equal(fs.existsSync(path.join(app, a)), false);
  assert.equal(fs.existsSync(path.join(app, b)), true, '未写入的 B 不能被回滚删除');
});

test('commit/rollback：written 列表与 hashAfter 用于冲突检测', () => {
  const app = path.join(TMP, 'commit-app');
  const data = path.join(TMP, 'commit-data');
  const root = path.join(data, 'plugin-data', 'self-fix');
  const rel = 'src/commit-target.js';
  write(path.join(app, rel), 'export const v = 1;\n');
  const rec = {
    id: 'commit-check',
    proposal: {
      changes: [{ scope: 'code', path: rel, hunks: [{ from: 1, to: 1, replacement: 'export const v = 2;' }] }]
    }
  };
  // 手动准备暂存区（commit 的直接测试绕过 apply 的批准流程）
  const staged = path.join(root, 'staging', rec.id, 'code', 'src', 'commit-target.js');
  write(staged, 'export const v = 2;\n');
  const out = commit(root, rec.id, app, data, rec);
  assert.equal(out.ok, true, out.error);
  assert.equal(out.written.length, 1);
  assert.ok(out.written[0].hashAfter);
  rec.snapshot = { files: out.files, written: out.written, at: Date.now() };

  // 落地后有人又改了一次 → 回滚必须拒绝覆盖
  write(path.join(app, rel), 'export const v = 3;\n');
  const rb = rollback(root, rec.id, app, data, rec);
  assert.equal(rb.ok, false);
  // 2026-12-06：单个文件冲突时整笔没有可回滚项，文案从"回滚冲突"改为"回滚未执行"，
  //   语义不变（仍是拒绝覆盖、ok:false）。
  assert.match(rb.error, /回滚未执行|回滚冲突/);
  assert.equal(rb.skipped.length, 1);
  assert.match(fs.readFileSync(path.join(app, rel), 'utf8'), /v = 3/);
});

test('rollback：多文件时只跳过冲突项，其余照常回滚（2026-12-06 复核）', () => {
  const app = path.join(TMP, 'partial-app');
  const data = path.join(TMP, 'partial-data');
  const root = path.join(data, 'plugin-data', 'self-fix');
  const a = 'src/partial-a.js';
  const b = 'src/partial-b.js';
  write(path.join(app, a), 'export const a = 1;\n');
  write(path.join(app, b), 'export const b = 1;\n');
  const rec = {
    id: 'partial-check',
    proposal: {
      changes: [
        { scope: 'code', path: a, hunks: [{ from: 1, to: 1, replacement: 'export const a = 2;' }] },
        { scope: 'code', path: b, hunks: [{ from: 1, to: 1, replacement: 'export const b = 2;' }] }
      ]
    }
  };
  write(path.join(root, 'staging', rec.id, 'code', 'src', 'partial-a.js'), 'export const a = 2;\n');
  write(path.join(root, 'staging', rec.id, 'code', 'src', 'partial-b.js'), 'export const b = 2;\n');
  const out = commit(root, rec.id, app, data, rec);
  assert.equal(out.ok, true, out.error);
  assert.equal(out.written.length, 2);
  rec.snapshot = { files: out.files, written: out.written, at: Date.now() };

  // 只有 a 被再次修改：a 跳过（保留用户改动），b 照常还原
  write(path.join(app, a), 'export const a = 3;\n');
  const rb = rollback(root, rec.id, app, data, rec);
  assert.equal(rb.ok, true, rb.error);
  assert.equal(rb.skipped.length, 1);
  assert.equal(rb.skipped[0].path, a);
  assert.match(fs.readFileSync(path.join(app, a), 'utf8'), /a = 3/);
  assert.match(fs.readFileSync(path.join(app, b), 'utf8'), /b = 1/);
  assert.ok(rb.restored.includes(b), '未冲突的文件必须被还原');
});
