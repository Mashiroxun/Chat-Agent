// 2026-12-06 审计 P1/P2 回归：forge 闸门/加载器策略一致、备份隔离、票据绑定、
// 深度限额、开发文件工具 realpath。
//
// 只写 TMP；像 harness-bugfix-p2 一样先设 QQ_AGENT_DATA_DIR 再动态 import。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-forge-hardening-'));
const DATA = path.join(TMP, 'data');
const APP_ROOT = path.join(TMP, 'app');
process.env.QQ_AGENT_DATA_DIR = DATA;
fs.mkdirSync(path.join(APP_ROOT, 'skills'), { recursive: true });
fs.mkdirSync(path.join(APP_ROOT, 'plugins'), { recursive: true });
fs.writeFileSync(path.join(APP_ROOT, 'builtin-modules.json'), JSON.stringify({ modules: [] }), 'utf8');

const importAt = (rel) => import(pathToFileURL(path.join(APP, rel)).href);
const gate = await importAt('src/harness/forge/gate.js');
const tools = await importAt('src/harness/forge/forge-tools.js');
const forge = await importAt('src/harness/forge/index.js');
const executor = await importAt('src/harness/dev/executor.js');

const ctx = { dataRoot: DATA, appRoot: APP_ROOT };
const staging = path.join(DATA, 'plugin-data', 'extension-forge', 'staging');

after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

function writeDraft(id, { manifest = {}, entry = 'index.js', code = '', extra = {} } = {}) {
  const dir = path.join(staging, id);
  fs.mkdirSync(dir, { recursive: true });
  const m = {
    id, name: id, version: '1.0.0', apiVersion: 1, entry,
    ...manifest
  };
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(m, null, 2));
  fs.writeFileSync(path.join(dir, entry), code || 'export function register() {}\n');
  for (const [p, v] of Object.entries(extra)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), v);
  }
  return dir;
}

const codes = (r, level = 'block') => r.issues.filter((i) => i.level === level).map((i) => i.code);

// ── P1：Electron 内置模块不能过闸 ─────────────────────────────────────────
test('P1：original-fs / electron 被 dangerous-import block', () => {
  writeDraft('p1-orig', { code: "import fs from 'original-fs';\nexport function register() {}\n" });
  let r = gate.runGates(ctx, 'p1-orig');
  assert.ok(codes(r).includes('dangerous-import'), `original-fs 必须 block，实际：${codes(r)}`);

  writeDraft('p1-electron', { code: "import { app } from 'electron';\nexport function register() {}\n" });
  r = gate.runGates(ctx, 'p1-electron');
  assert.ok(codes(r).includes('dangerous-import'), `electron 必须 block，实际：${codes(r)}`);
});

// ── P2-1：普通第三方会 \`被加载器硬拒绝\` 的能力必须 block ─────────────────
test('P2-1：普通第三方的 fs/eval/裸 fetch/动态 import 均 block', () => {
  const cases = [
    ['fs', "import fs from 'node:fs';\nexport function register() {}\n", 'dangerous-import'],
    ['eval', "export function register() { return eval('1'); }\n", 'dynamic-eval'],
    ['fetch', "export function register() { return fetch('https://x'); }\n", 'bare-fetch'],
    ['dyn', "export async function register() { await import('./lib/' + 'x.js'); }\n", 'dynamic-load-nonliteral']
  ];
  for (const [id, code, want] of cases) {
    writeDraft(`p2-${id}`, { code });
    const r = gate.runGates(ctx, `p2-${id}`, { profile: 'third-party', loaderExempt: false });
    assert.ok(codes(r).includes(want), `${id} 必须是 block（${want}），实际：${codes(r)}`);
  }
});

test('P2-1：loaderExempt（内置/trusted）保留 confirm；api.fetch 不命中 bare-fetch', () => {
  writeDraft('p2-exempt', { code: "import fs from 'node:fs';\nexport function register() {}\n" });
  let r = gate.runGates(ctx, 'p2-exempt', { profile: 'third-party', loaderExempt: true });
  assert.equal(r.blocking, 0, `内置/信任目标应可 confirm，实际 block=${codes(r)}`);
  assert.ok(r.confirm > 0, 'fs 在豁免目标上仍应要求确认');

  writeDraft('p2-apifetch', { code: "export function register(api) { return api.fetch('https://x'); }\n" });
  r = gate.runGates(ctx, 'p2-apifetch', { profile: 'third-party', loaderExempt: false });
  assert.equal(codes(r).includes('bare-fetch'), false, 'api.fetch 不能被 bare-fetch 误伤');

  writeDraft('p2-stringfetch', {
    code: "export const help = 'docs: do not call fetch(url) directly';\nexport function register() { return help; }\n"
  });
  r = gate.runGates(ctx, 'p2-stringfetch', { profile: 'third-party', loaderExempt: false });
  assert.equal(codes(r).includes('bare-fetch'), false, '字符串里的 fetch( 不能误报为裸 fetch');
});

test('P2-1：.cjs 入口在普通第三方被 block（加载器硬拒绝 CJS）', () => {
  writeDraft('p2-cjs', { entry: 'index.cjs', code: 'module.exports = {};\n' });
  const r = gate.runGates(ctx, 'p2-cjs', { profile: 'third-party', loaderExempt: false });
  assert.ok(codes(r).includes('cjs-entry'), `应命中 cjs-entry，实际：${codes(r)}`);
});

// ── P2-4：深度限额与统计/复制同口径 ───────────────────────────────────────
test('P2-4：9 层目录被拒绝，8 层可写且统计可见', () => {
  const deep9 = Array.from({ length: 9 }, (_, i) => `d${i}`).join('/');
  const deep8 = Array.from({ length: 8 }, (_, i) => `d${i}`).join('/');
  const wctx = { ...ctx, draftId: 'depth-1', limits: { maxFiles: 20, maxFileBytes: 262144, maxTotalBytes: 1048576 } };
  assert.equal(tools.resolveDraftPath(wctx, 'depth-1', `${deep9}/x.js`).tooDeep, true);
  assert.equal(tools.writeFileTool(wctx, { path: `${deep9}/x.js`, content: 'x' }).isError, true);
  assert.ok(tools.writeFileTool(wctx, { path: `${deep8}/x.js`, content: 'x' }).content.includes('已写入'));
  const st = tools.draftStats(wctx, 'depth-1');
  assert.equal(st.count, 1, '8 层文件应被统计');
  assert.equal(st.total, 1);
});

test('P2-4：已有深层文件在 gate 结构闸被 block（不会装到一半才失败）', () => {
  const deep = path.join(staging, 'depth-gate', ...Array.from({ length: 9 }, (_, i) => `d${i}`));
  fs.mkdirSync(deep, { recursive: true });
  fs.writeFileSync(path.join(staging, 'depth-gate', 'plugin.json'), JSON.stringify({ id: 'depthgate', name: 'd', version: '1', apiVersion: 1 }));
  fs.writeFileSync(path.join(staging, 'depth-gate', 'index.js'), 'export function register() {}\n');
  fs.writeFileSync(path.join(deep, 'x.js'), 'x');
  const r = gate.runGates(ctx, 'depth-gate');
  assert.ok(codes(r).includes('too-deep'), `应命中 too-deep，实际：${codes(r)}`);
});

test('P2-4：zip 导入遇深层条目整包拒绝，不写半份', () => {
  const deep = Array.from({ length: 9 }, (_, i) => `d${i}`).join('/');
  const out = tools.extractZipToDraft(ctx, 'depth-zip', Buffer.from('x'), () => ([
    { name: 'plugin.json', data: Buffer.from(JSON.stringify({ id: 'depthzip', name: 'z', version: '1', apiVersion: 1 })) },
    { name: `${deep}/x.js`, data: Buffer.from('x') }
  ]));
  assert.equal(out.ok, false);
  assert.match(out.error, /目录层级过深/);
  assert.equal(fs.existsSync(path.join(staging, 'depth-zip')), false, '拒绝前不应创建草稿目录');
});

// ── P2-2/P2-3/P2-6：票据目标、备份隔离、失败保护 ──────────────────────────
function addInstalled(dirName, id, version = '1') {
  const dir = path.join(APP_ROOT, 'skills', dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'skill.json'), JSON.stringify({
    id, name: dirName, version, apiVersion: 1
  }));
  fs.writeFileSync(path.join(dir, 'index.js'), `export const v = ${JSON.stringify(version)};\n`);
  return dir;
}

function addBackup(kind, safeDir, stamp, id, version = '1') {
  const dir = path.join(DATA, 'plugin-data', 'extension-forge', 'backups', kind, safeDir, stamp);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'skill.json'), JSON.stringify({ id, name: safeDir, version, apiVersion: 1 }));
  fs.writeFileSync(path.join(dir, 'index.js'), `export const v = ${JSON.stringify(version)};\n`);
  return dir;
}

test('P2-3：install 票不能改调 upgrade-install；upgrade 票目标不匹配被拒', () => {
  forge.setup({ appRoot: APP_ROOT, config: () => ({}), log: () => {} });
  addInstalled('shared', 'shared', '1');
  addInstalled('other', 'shared', '1');

  const normal = writeDraft('ticket-normal', {
    manifest: { id: 'shared', name: 'shared', version: '2' },
    code: 'export function register() {}\n'
  });
  assert.ok(fs.existsSync(normal));
  const t = forge.providers['forge.confirm-ticket']({ draftId: 'ticket-normal', human: true });
  assert.equal(t.ok, true, t.error);
  assert.equal(t.action, 'install');
  const wrongAction = forge.providers['forge.upgrade-install']({
    draftId: 'ticket-normal', kind: 'skill', dir: 'shared', approvalToken: t.approvalToken
  });
  assert.equal(wrongAction.ok, false);
  assert.match(wrongAction.error, /升级目标记录|upgradeOf/);

  const started = forge.providers['forge.upgrade-start']({ kind: 'skill', dir: 'shared' });
  assert.equal(started.ok, true, started.error);
  const tu = forge.providers['forge.confirm-ticket']({ draftId: started.draftId, human: true });
  assert.equal(tu.ok, true, tu.error);
  assert.equal(tu.action, 'upgrade');
  const wrongTarget = forge.providers['forge.upgrade-install']({
    draftId: started.draftId, kind: 'skill', dir: 'other', approvalToken: tu.approvalToken
  });
  assert.equal(wrongTarget.ok, false);
  assert.match(wrongTarget.error, /升级目标不一致|升级目标记录/);
});

test('P2-3：upgrade 备份落在 kind/safeDir 下，rollback 忽略不同 id 备份并恢复正确版本', () => {
  forge.setup({ appRoot: APP_ROOT, config: () => ({}), log: () => {} });
  // 复用上一测试的 shared；start 一份升级草稿并改内容
  const started = forge.providers['forge.upgrade-start']({ kind: 'skill', dir: 'shared' });
  assert.equal(started.ok, true, started.error);
  const draftDir = path.join(staging, started.draftId);
  fs.writeFileSync(path.join(draftDir, 'index.js'), 'export const v = "2";\n');
  const t = forge.providers['forge.confirm-ticket']({ draftId: started.draftId, human: true });
  assert.equal(t.ok, true, t.error);
  assert.equal(t.action, 'upgrade');
  const up = forge.providers['forge.upgrade-install']({
    draftId: started.draftId, kind: 'skill', dir: 'shared', approvalToken: t.approvalToken
  });
  assert.equal(up.ok, true, up.error);
  assert.match(up.backup, /backups[\\/]skill[\\/]shared/);

  // 放一份同目录、但 manifest.id 不同的"更新"备份，rollback 必须忽略它。
  addBackup('skill', 'shared', '9999-01-01T00-00-00-000Z', 'other', '9');
  const rb = forge.providers['forge.rollback']({ kind: 'skill', dir: 'shared' });
  assert.equal(rb.ok, true, rb.error);
  assert.equal(fs.readFileSync(path.join(APP_ROOT, 'skills', 'shared', 'index.js'), 'utf8').trim(),
    'export const v = "1";', '必须恢复到升级前版本，不能恢复 other 的 9');
});

test('P2-3：旧票据仍可用于 install，但不能用于 upgrade（兼容口径）', () => {
  forge.setup({ appRoot: APP_ROOT, config: () => ({}), log: () => {} });
  writeDraft('legacy-install', {
    manifest: { id: 'legacyinstall', name: 'legacyinstall', version: '1' },
    code: 'export function register() {}\n'
  });
  const g = forge.providers['forge.gate']({ draftId: 'legacy-install' });
  const metaPath = path.join(staging, '_meta', 'legacy-install.json');
  const token = 'test-legacy-token-install';
  fs.writeFileSync(metaPath, JSON.stringify({
    approval: { token, digest: g.digest, at: Date.now(), consumed: false }
  }), 'utf8');
  const installed = forge.providers['forge.install']({ draftId: 'legacy-install', approvalToken: token });
  assert.equal(installed.ok, true, installed.error);

  addInstalled('legacy-target', 'legacyup', '1');
  const started = forge.providers['forge.upgrade-start']({ kind: 'skill', dir: 'legacy-target' });
  assert.equal(started.ok, true, started.error);
  const ug = forge.providers['forge.gate']({ draftId: started.draftId });
  const upMetaPath = path.join(staging, '_meta', `${started.draftId}.json`);
  const upMeta = JSON.parse(fs.readFileSync(upMetaPath, 'utf8'));
  upMeta.approval = { token: 'test-legacy-token-upgrade', digest: ug.digest, at: Date.now(), consumed: false };
  fs.writeFileSync(upMetaPath, JSON.stringify(upMeta), 'utf8');
  const rejected = forge.providers['forge.upgrade-install']({
    draftId: started.draftId, kind: 'skill', dir: 'legacy-target', approvalToken: 'test-legacy-token-upgrade'
  });
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /旧格式|重新确认升级/);
});

test('P2-6：回滚准备失败时保留原版（不再先删原版再覆盖残份）', () => {
  forge.setup({ appRoot: APP_ROOT, config: () => ({}), log: () => {} });
  const target = addInstalled('deep-target', 'deeptarget', '2');
  const deep = path.join(target, ...Array.from({ length: 9 }, (_, i) => `d${i}`));
  fs.mkdirSync(deep, { recursive: true });
  fs.writeFileSync(path.join(deep, 'x.js'), 'x');
  addBackup('skill', 'deep-target', '2026-01-01T00-00-00-000Z', 'deeptarget', '1');
  const before = fs.readFileSync(path.join(target, 'index.js'), 'utf8');
  const rb = forge.providers['forge.rollback']({ kind: 'skill', dir: 'deep-target' });
  assert.equal(rb.ok, false);
  assert.match(rb.error, /目标未做任何改动|保存回滚前现场失败/);
  assert.equal(fs.readFileSync(path.join(target, 'index.js'), 'utf8'), before, '原版必须保留');
  assert.equal(fs.existsSync(path.join(deep, 'x.js')), true, '深层文件也必须保留');
});

// ── P2-5：dev 文件工具 realpath containment ─────────────────────────────
test('P2-5：dev 文件工具拒绝 junction 指向项目外', async (t) => {
  if (process.platform !== 'win32') { t.skip('junction 仅 Windows'); return; }
  const project = path.join(TMP, 'dev-project');
  const outside = path.join(TMP, 'dev-outside');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP-SECRET');
  fs.writeFileSync(path.join(outside, 'victim.txt'), 'victim');
  try {
    execFileSync('cmd', ['/c', 'mklink', '/J', path.join(project, 'link'), outside], { stdio: 'ignore' });
  } catch {
    t.skip('无法创建 junction（权限不足）');
    return;
  }
  const { defs } = executor.buildDevTools(project, path.join(project, 'work'));
  const read = defs.find((d) => d.id === 'dev_read_file');
  const write = defs.find((d) => d.id === 'dev_write_file');
  const del = defs.find((d) => d.id === 'dev_delete_file');
  assert.equal((await read.execute({}, { path: 'link/secret.txt' })).isError, true);
  assert.equal((await write.execute({}, { path: 'link/pwned.txt', content: 'x' })).isError, true);
  assert.equal((await del.execute({}, { path: 'link/victim.txt' })).isError, true);
  assert.equal(fs.existsSync(path.join(outside, 'pwned.txt')), false);
  assert.equal(fs.existsSync(path.join(outside, 'victim.txt')), true);
  // 正常项目内路径不受影响
  fs.writeFileSync(path.join(project, 'ok.txt'), 'ok');
  assert.equal((await read.execute({}, { path: 'ok.txt' })).isError, undefined);
});
