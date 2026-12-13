// BugFix 快捷路径第一批修复的回归测试（2026-11-29）。
//   T0  forge.upgrade-install 备份目录段回落已校验 safeDir（源码契约断言）
//   P2-1 fix 协议闸与 forge 闸危险规则漂移：同一危险样本两边都必须阻断
//   P2-2 applyHunks 基文件漂移：批准窗口内基文件多一行 → apply 必须拒绝
//   P2-3 vLoad 多文件模块：入口 import 兄弟文件 → 合成副本后 SMOKE_OK
//
// 全部只写临时目录（TMP），不碰安装目录下的真实 data。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-harness-p2-'));
// 被测模块在 import 期算 DATA_DIR —— 必须先设 env 再动态 import。
process.env.QQ_AGENT_DATA_DIR = TMP;

const fix = await import('../src/harness/fix/index.js');
const checks = await import('../src/harness/fix/checks.js');
const gate = await import('../src/harness/forge/gate.js');
const shared = await import('../src/harness/danger-rules.mjs');

const SAMPLE = "import x from 'node:https'; const e2 = process['exit'];";

function makeApp(name) {
  const app = path.join(TMP, name);
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, 'builtin-modules.json'), JSON.stringify({ modules: [] }), 'utf8');
  return app;
}

function enableFix(appRoot) {
  fix.setup({
    config: () => ({ fixEnabled: true, allowCoreFiles: false }),
    log: () => {}, appRoot
  });
}

function proposalFor(rel, hunks, verifyPlan = [{ verifier: 'syntax' }, { verifier: 'protocol' }]) {
  return {
    rootCause: '基线错误', expectedEffect: '改为正确值', rollback: '回滚到原内容',
    changes: [{ scope: 'code', path: rel, intent: '最小改动', hunks }],
    verifyPlan
  };
}

test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

// ── T0 收口：备份根按 kind + safeDir 隔离（2026-12-06 审计 P2-3）──
test('forge 备份根包含 kind/safeDir，rollback 不再按 manifest.id 共享目录', () => {
  const src = fs.readFileSync(path.join(APP, 'src/harness/forge/index.js'), 'utf8');
  const upgrade = src.slice(src.indexOf("'forge.upgrade-install'"), src.indexOf("'forge.rollback'"));
  const rollback = src.slice(src.indexOf("'forge.rollback'"));
  assert.match(upgrade, /'backups', kind, safeDir/,
    'upgrade-install 备份必须落在 backups/<kind>/<safeDir>/');
  assert.match(upgrade, /pruneBackups\(backupRoot/,
    '只清理当前 kind/safeDir 的备份');
  assert.match(rollback, /'backups', kind, safeDir/,
    'rollback 必须从同一 kind/safeDir 备份根找');
  assert.match(rollback, /String\(m\.manifest\.id\) !== targetManifestId/,
    '候选备份的 manifest.id 必须与目标一致');
  assert.equal(/backupSeg/.test(upgrade), false, '不得再使用 backups/<manifest.id> 的旧布局');
});

// ── P2-1 危险规则漂移 ───────────────────────────────────────────────────
test('P2-1 共享真源覆盖 http/https 导入与 process[exit]：两道闸同一结论', () => {
  // 真源本身必须已含漂移补项（防止有人改回手抄弱版）。
  assert.equal(shared.DANGER_PATTERNS.dangerousImport.test("import x from 'node:https';"), true);
  assert.equal(shared.DANGER_PATTERNS.builtinModuleBypass.test("const e2 = process['exit'];"), true);

  // ① forge 闸：造一份含样本的技能草稿，真跑 runGates。
  const dctx = { dataRoot: path.join(TMP, 'forge-data'), appRoot: APP, limits: {} };
  const draftId = 'p21-sample';
  const dir = path.join(dctx.dataRoot, 'plugin-data', 'extension-forge', 'staging', draftId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'skill.json'), JSON.stringify({ id: 'p21sample', name: 'P21', apiVersion: 1 }), 'utf8');
  fs.writeFileSync(path.join(dir, 'index.js'), SAMPLE + '\n', 'utf8');
  const g = gate.runGates(dctx, draftId, { allowNetwork: false });
  assert.ok(g.blocking > 0, 'forge 闸必须阻断该样本');
  assert.ok(g.issues.some((i) => i.level === 'block' && i.code === 'dangerous-import'), 'forge 命中危险导入');
  assert.ok(g.issues.some((i) => i.level === 'block' && i.code === 'builtin-module-bypass'), 'forge 命中内置模块绕过');

  // ② fix 协议闸：preview 模式在内存里套 hunks，无需真写暂存区。
  const app = makeApp('p21-app');
  const rel = 'plugins/p21sample/index.js';
  fs.mkdirSync(path.dirname(path.join(app, rel)), { recursive: true });
  fs.writeFileSync(path.join(app, rel), SAMPLE + '\n', 'utf8');
  const rec = {
    id: 'p21-fix', target: { file: rel },
    proposal: proposalFor(rel, [{ from: 1, to: 1, replacement: SAMPLE }])
  };
  const p = checks.runProtocolGate(path.join(TMP, 'fix-root'), app, TMP, rec, { preview: true });
  assert.equal(p.passed, false, 'fix 协议闸必须同样阻断该样本');
  assert.ok(p.blocking > 0);
  assert.ok(p.violations.some((v) => v.level === 'block' && v.code === 'P6' && /导入高危|内置模块|绕过/.test(v.title)),
    `fix 应命中危险规则，实际：${p.violations.map((v) => v.title).join(' | ')}`);
});

// ── P2-2 基文件漂移 ─────────────────────────────────────────────────────
test('P2-2 批准窗口内基文件多一行 → apply 拒绝，不静默套错行', () => {
  const app = makeApp('p22-drift');
  enableFix(app);
  const rel = 'plugins/p22drift/index.js';
  fs.mkdirSync(path.dirname(path.join(app, rel)), { recursive: true });
  const original = "export const v = 1;\nexport function setup(api){ api.log(v); }\n";
  fs.writeFileSync(path.join(app, rel), original, 'utf8');

  const made = fix.providers['fix.create']({
    question: 'q', answer: 'a', target: { file: rel },
    proposal: proposalFor(rel, [{ from: 1, to: 1, replacement: 'export const v = 2;' }])
  });
  assert.equal(made.ok, true, made.error);
  const ticket = fix.providers['fix.approve']({ fixId: made.fixId });
  assert.equal(ticket.ok, true, ticket.error);

  // 模拟"同文件另一个工单先落地 / 用户手改"：基文件头部多一行，行号整体 +1。
  fs.writeFileSync(path.join(app, rel), `// drift\n${original}`, 'utf8');
  const applied = fix.providers['fix.apply']({ fixId: made.fixId, approvalToken: ticket.approvalToken });
  assert.equal(applied.ok, false, '基文件漂移后必须拒绝应用');
  assert.match(applied.error || '', /基文件.*变化|重新提案/);
  assert.equal(applied.rePropose, true);
  assert.equal(fs.readFileSync(path.join(app, rel), 'utf8'), `// drift\n${original}`, '真实文件不得被改动');
});

test('P2-2 原有工单流程（无漂移）create→approve→apply→verify→commit 全绿', () => {
  const app = makeApp('p22-happy');
  enableFix(app);
  const rel = 'plugins/p22happy/index.js';
  fs.mkdirSync(path.dirname(path.join(app, rel)), { recursive: true });
  fs.writeFileSync(path.join(app, rel), "export const v = 1;\nexport function setup(api){ api.log(v); }\n", 'utf8');

  const made = fix.providers['fix.create']({
    question: 'q', answer: 'a', target: { file: rel },
    proposal: proposalFor(rel, [{ from: 1, to: 1, replacement: 'export const v = 2;' }])
  });
  assert.equal(made.ok, true, made.error);
  const ticket = fix.providers['fix.approve']({ fixId: made.fixId });
  assert.equal(ticket.ok, true, ticket.error);
  const applied = fix.providers['fix.apply']({ fixId: made.fixId, approvalToken: ticket.approvalToken });
  assert.equal(applied.ok, true, `apply 失败：${applied.error}`);
  const verified = fix.providers['fix.verify']({ fixId: made.fixId });
  assert.equal(verified.ok, true, verified.error);
  assert.equal(verified.verify.passed, true, JSON.stringify(verified.verify.items));
  const committed = fix.providers['fix.commit']({ fixId: made.fixId });
  assert.equal(committed.ok, true, committed.error);
  assert.match(fs.readFileSync(path.join(app, rel), 'utf8'), /export const v = 2;/);
});

// ── P2-3 多文件模块 vLoad ───────────────────────────────────────────────
test('P2-3 入口依赖未改动的兄弟文件：完整 fix apply + verify 通过', () => {
  const app = makeApp('p23-multi');
  enableFix(app);
  const modDir = path.join(app, 'skills', 'multi');
  fs.mkdirSync(modDir, { recursive: true });
  fs.writeFileSync(path.join(modDir, 'sibling.js'), "export function helper(){ return 'ok'; }\n", 'utf8');
  const entry = "import { helper } from './sibling.js';\nexport function setup(api){ api.log(helper()); }\n";
  fs.writeFileSync(path.join(modDir, 'index.js'), entry, 'utf8');

  const rel = 'skills/multi/index.js';
  const made = fix.providers['fix.create']({
    question: 'q', answer: 'a', target: { file: rel },
    proposal: proposalFor(rel, [{ from: 2, to: 2, replacement: 'export function setup(api){ api.log(helper()); /* patched */ }' }],
      [{ verifier: 'syntax' }, { verifier: 'protocol' }, { verifier: 'load' }])
  });
  assert.equal(made.ok, true, made.error);
  const ticket = fix.providers['fix.approve']({ fixId: made.fixId });
  assert.equal(ticket.ok, true, ticket.error);
  const applied = fix.providers['fix.apply']({ fixId: made.fixId, approvalToken: ticket.approvalToken });
  assert.equal(applied.ok, true, applied.error);
  const verified = fix.providers['fix.verify']({ fixId: made.fixId });
  assert.equal(verified.ok, true, verified.error);
  const loads = verified.verify.items.filter((i) => i.verifier === 'load');
  assert.equal(loads.length, 1, '应产出一条加载冒烟结果');
  assert.equal(loads[0].status, 'pass', `load 应通过，实际：${loads[0].detail}\n${loads[0].stdout || ''}`);
  assert.match(loads[0].stdout || '', /SMOKE_OK/);
  assert.equal(verified.verify.passed, true, JSON.stringify(verified.verify.items));
});

test('P2-3 单文件入口行为不变：无兄弟依赖仍正常冒烟', () => {
  const app = makeApp('p23-single');
  enableFix(app);
  const modDir = path.join(app, 'skills', 'single');
  fs.mkdirSync(modDir, { recursive: true });
  const entry = "export function setup(api){ api.log('single'); }\n";
  fs.writeFileSync(path.join(modDir, 'index.js'), entry, 'utf8');

  const rel = 'skills/single/index.js';
  const made = fix.providers['fix.create']({
    question: 'q', answer: 'a', target: { file: rel },
    proposal: proposalFor(rel, [{ from: 1, to: 1, replacement: "export function setup(api){ api.log('single-patched'); }" }],
      [{ verifier: 'syntax' }, { verifier: 'protocol' }, { verifier: 'load' }])
  });
  assert.equal(made.ok, true, made.error);
  const ticket = fix.providers['fix.approve']({ fixId: made.fixId });
  assert.equal(ticket.ok, true, ticket.error);
  assert.equal(fix.providers['fix.apply']({ fixId: made.fixId, approvalToken: ticket.approvalToken }).ok, true);
  const verified = fix.providers['fix.verify']({ fixId: made.fixId });
  const loads = verified.verify.items.filter((i) => i.verifier === 'load');
  assert.equal(loads[0].status, 'pass', `单文件 load 不应退化：${loads[0]?.detail}`);
});
