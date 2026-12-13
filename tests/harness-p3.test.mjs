// 交接单第三节 11 项 P3 的回归测试（2026-11-29）。
// 行为级：P3-1 收尾提醒过滤 / P3-2 文件计数 / P3-3 超长单行提示 /
//         P3-6 终态工单守闸 / P3-7 原子落地无临时文件残留。
// 契约级：P3-2 截图序号、P3-4 目录复制深度与链接、P3-5 保留名、
//         P3-8 DATA_DIR 真源、P3-9 文案括号、P3-10 idle 兜底、P3-11 除零守卫。
// 只写临时目录，不碰真实 G:\QQagent\data。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-harness-p3-'));
process.env.QQ_AGENT_DATA_DIR = TMP;

const src = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

const executor = await import('../src/harness/dev/executor.js');
const fix = await import('../src/harness/fix/index.js');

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

function tool(defs, id) {
  const def = defs.find((d) => d.id === id);
  assert.ok(def, `缺少工具 ${id}`);
  return def;
}

test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

// ── P3-1 轮次收尾提醒不随上下文落盘（行为 + 契约）──────────────────────
test('P3-1 收尾提醒只属于本轮：可识别、读入与落盘都过滤', () => {
  const note = { role: 'user', content: '【系统提醒】工具轮次快用完了，请收尾：停止调用工具' };
  assert.equal(executor.isTurnNote(note), true, '注入的收尾提醒必须可识别');
  assert.equal(executor.isTurnNote({ role: 'user', content: '正常发言' }), false, '不能误伤正常消息');
  assert.equal(executor.isTurnNote({ role: 'assistant', content: note.content }), false, '只看 user 消息');

  const code = src('src/harness/dev/executor.js');
  assert.match(code, /priorMessages\.filter\(\(m\) => !isTurnNote\(m\)\)/, '读入历史时也要滤掉上一轮提醒');
  assert.match(code, /ctxOut\.messages = messages\.slice\(1\)\.filter\(\(m\) => !isTurnNote\(m\)\)/,
    '落盘前必须剔除本轮注入的收尾提醒');
});

// ── P3-2 截图独立编号 + 文件上限按真实写盘数计（行为 + 契约）────────────
test('P3-2 文件上限按真实写盘数计，非写文件调用不占额度', async () => {
  const project = path.join(TMP, 'p32-project');
  const work = path.join(TMP, 'p32-work');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  const { defs, bag } = executor.buildDevTools(project, work);
  const writer = tool(defs, 'dev_write_file');
  const reader = tool(defs, 'dev_read_file');

  for (let i = 0; i < 5; i += 1) {
    const r = await reader.execute({}, { path: `p32/nope-${i}.txt` });
    assert.ok(r.isError, '读不存在的文件只是报错，不应计入写盘数');
  }
  assert.equal(bag.files, 0, '读文件不能算进「单轮文件数」');
  for (let i = 0; i < 3; i += 1) {
    const r = await writer.execute({}, { path: `p32/note-${i}.txt`, content: `v${i}` });
    assert.equal(r.isError, undefined, `写入失败：${r.content}`);
  }
  assert.equal(bag.files, 3, '文件数只统计真正写盘成功的 3 个文件');

  const code = src('src/harness/dev/executor.js');
  assert.match(code, /const bag = \{[^}]*count: 0, files: 0\s*\}/, 'files 必须与 count 分开计数');
  assert.match(code, /bag\.files >= MAX_FILE_COUNT/, '上限必须看 files，不能看 count');
  assert.match(code, /function nextShotNumber\(shotDir\)/, '截图序号必须从磁盘已有文件推导');
  assert.match(code, /shot-\$\{nextShotNumber\(shotDir\)\}\.png/, '截图文件名必须用独立序号');
  assert.equal(/shot-\$\{bag\.count\}/.test(code), false, '不得再用共享 count 当截图名');
});

// ── P3-3 超长单行不谎报「已到文件末尾」（行为）──────────────────────────
test('P3-3 单行就超长时注明剩余已省略，且不谎报读完整个文件', async () => {
  const project = path.join(TMP, 'p33-project');
  const work = path.join(TMP, 'p33-work');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  const line = 'x'.repeat(9000);
  fs.writeFileSync(path.join(project, 'long.txt'), `${line}\nsecond line\n`, 'utf8');
  const { defs } = executor.buildDevTools(project, work);
  const r = await tool(defs, 'dev_read_file').execute({}, { path: 'long.txt' });
  assert.match(r.content, /该行剩余部分已省略/, '必须明确告诉模型这一行没读完');
  assert.match(r.content, /最后一行未读完/, '进度提示不能用整行口径');
  assert.equal(/已到文件末尾/.test(r.content), false, '文件其实还有第二行，不能说已到末尾');
});

// ── P3-4 目录复制深度与符号链接（契约）──────────────────────────────────
test('P3-4 copyDirFiltered 有深度上限并跳过符号链接/junction', () => {
  const code = src('src/harness/forge/index.js');
  const fn = code.slice(code.indexOf('function copyDirFiltered('), code.indexOf('/** 统计一个目录下的文件总数'));
  assert.match(fn, /depth > (?:8|MAX_DRAFT_DIR_DEPTH)/, '必须有深度上限');
  assert.match(fn, /isSymbolicLink\(\)/, '必须检测链接');
  assert.match(fn, /if \(link\) continue;/, '链接必须跳过，不能递归');
});

// ── P3-5 Windows 保留名（契约）──────────────────────────────────────────
test('P3-5 安装目录名拒绝 Windows 保留设备名与尾部点/空格', () => {
  const code = src('src/harness/forge/index.js');
  assert.ok(code.includes('const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\\.|$)/i'),
    '保留名正则必须存在');
  const fn = code.slice(code.indexOf('function installedDirName('), code.indexOf('function installedBase('));
  assert.match(fn, /WINDOWS_RESERVED_NAME\.test\(s\)/, '保留名检查必须在校验函数内');
  assert.match(fn, /\[\. \]\$/, '尾部点/空格必须拒绝');
});

// ── P3-6 终态工单不可重跑协议闸（行为）──────────────────────────────────
test('P3-6 已 committed 工单重跑 fix.gate 必须拒绝，审计字段不被改写', () => {
  const app = path.join(TMP, 'p36-app');
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, 'builtin-modules.json'), JSON.stringify({ modules: [] }), 'utf8');
  enableFix(app);
  const rel = 'plugins/p36/index.js';
  fs.mkdirSync(path.dirname(path.join(app, rel)), { recursive: true });
  fs.writeFileSync(path.join(app, rel), 'export const v = 1;\n', 'utf8');

  const made = fix.providers['fix.create']({
    question: 'q', answer: 'a', target: { file: rel },
    proposal: proposalFor(rel, [{ from: 1, to: 1, replacement: 'export const v = 2;' }])
  });
  assert.equal(made.ok, true, made.error);
  const ticket = fix.providers['fix.approve']({ fixId: made.fixId });
  assert.equal(ticket.ok, true, ticket.error);
  assert.equal(fix.providers['fix.apply']({ fixId: made.fixId, approvalToken: ticket.approvalToken }).ok, true);
  assert.equal(fix.providers['fix.verify']({ fixId: made.fixId }).ok, true);
  assert.equal(fix.providers['fix.commit']({ fixId: made.fixId }).ok, true);

  const gated = fix.providers['fix.gate']({ fixId: made.fixId });
  assert.equal(gated.ok, false, '终态工单必须拒绝重跑协议闸');
  assert.match(gated.error || '', /终态.*committed|工单已处于终态/);

  // discarded 同样是终态，审计字段也不允许被重跑改写。
  const rel2 = 'plugins/p36b/index.js';
  fs.mkdirSync(path.dirname(path.join(app, rel2)), { recursive: true });
  fs.writeFileSync(path.join(app, rel2), 'export const v = 1;\n', 'utf8');
  const made2 = fix.providers['fix.create']({
    question: 'q', answer: 'a', target: { file: rel2 },
    proposal: proposalFor(rel2, [{ from: 1, to: 1, replacement: 'export const v = 2;' }])
  });
  assert.equal(made2.ok, true, made2.error);
  assert.equal(fix.providers['fix.discard']({ fixId: made2.fixId, reason: '边界测试' }).ok, true);
  const gated2 = fix.providers['fix.gate']({ fixId: made2.fixId });
  assert.equal(gated2.ok, false, 'discarded 工单也必须拒绝重跑协议闸');
  assert.match(gated2.error || '', /终态.*discarded|工单已处于终态/);
});

// ── P3-7 commit 原子落地（契约 + 无临时文件残留）─────────────────────────
test('P3-7 commit 走 temp+rename，落地后无 .tmp 残留', () => {
  const code = src('src/harness/fix/core.js');
  assert.match(code, /function atomicCopyFile\(from, to\)/, '必须有原子落地函数');
  assert.match(code, /atomicCopyFile\(st, r\.abs\);/, 'commit 必须调用原子落地');
  assert.equal(/\n\s*fs\.copyFileSync\(st, r\.abs\);/.test(code), false, '不得再直接覆盖真实文件（注释里的旧写法不算）');
  const fn = code.slice(code.indexOf('function atomicCopyFile('), code.indexOf('function atomicCopyFile(') + 1200);
  assert.match(fn, /renameSync/, '必须 rename 成正式名');
  assert.match(fn, /\.tmp/, '必须写临时文件');

  const leftovers = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.tmp$/.test(e.name)) leftovers.push(p);
    }
  };
  walk(TMP);
  assert.deepEqual(leftovers, [], `原子落地不能留临时文件：${leftovers.join(', ')}`);
});

// ── P3-8 doctor 数据目录走 config.DATA_DIR（契约）────────────────────────
test('P3-8 体检与 harness 注入的 dataRoot 均以 config.DATA_DIR 为真源', () => {
  const doctor = src('src/harness/doctor/index.js');
  assert.match(doctor, /import \{ DATA_DIR \} from '\.\.\/\.\.\/config\.js'/, 'doctor 必须 import 真源');
  assert.match(doctor, /dataRoot = path\.join\(DATA_DIR, 'plugin-data', 'self-doctor'\)/, '不得再 env || "." 直拼');
  assert.equal(/\n\s*(?:const|let)\s+dataRoot[^\n]*QQ_AGENT_DATA_DIR/.test(doctor), false, '实际赋值不得再用 env || "."');
  const harness = src('src/harness/index.js');
  assert.match(harness, /import \{ DATA_DIR \} from '\.\.\/config\.js'/, '注入的 dataRoot 也走真源');
});

// ── P3-9 开发模型弹窗文案不多一个右括号（契约）──────────────────────────
test('P3-9 自检专用未启用时文案只有一个右括号', () => {
  const code = src('ui/app/13-doctor.js');
  assert.match(code, /: '（未启用）'\} > 全局/, '未启用分支后直接接 > 全局，不应再带一个字面右括号');
  assert.equal(/'（未启用）'\}）/.test(code), false, '不能再出现「（未启用））」');
});

// ── P3-10 桌宠 idle 兜底为 0（契约）─────────────────────────────────────
test('P3-10 拿不到空闲时长时按一直空闲处理，不误触发自动观察暂停', () => {
  const code = src('plugins/desktop-pet/lib/service.js');
  const tick = code.slice(code.indexOf('let idle = 0;'));
  assert.match(tick, /let idle = 0;/, '兜底必须是 0');
  assert.match(tick, /Number\.isFinite\(v\) \? v : 0/, '非有限值按 0');
  assert.match(tick, /catch \{ idle = 0; \}/, '异常按 0');
  assert.equal(/Infinity/.test(tick.slice(0, 400)), false, '兜底不得再是 Infinity');
});

// ── P3-11 桌宠道具缩放为 0 时不做除零（契约）────────────────────────────
test('P3-11 currentScale<=0 时 neutral 直接回退，不产生 NaN 坐标', () => {
  const code = src('ui/desktop-pet/daimeow-effects.js');
  const ni = code.indexOf('const neutral = (index, fallback) =>');
  const fn = code.slice(ni, code.indexOf('for (const el of elements)', ni));
  assert.match(fn, /currentScale > 0 \?/, '除法前必须检查缩放有效');
  assert.match(fn, /: fallback;/, '缩放不可用直接回退');
});
