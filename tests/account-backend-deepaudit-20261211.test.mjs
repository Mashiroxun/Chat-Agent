// 2026-12-11：多账号后端深审回归。
//
// 这些修复横跨注册表读写、worker 启停时序、窗口归属与退出链。electron/main.js
// 不能直接 import（依赖 electron 且模块求值即注册 IPC），所以：
//   · 注册表 / probeAccount 用 vm 抽出真实函数体，喂临时目录与假 fetch 跑行为；
//   · 启停/退出/导航守卫这类和 Electron 对象强耦合的路径，用源码契约钉住关键分支。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { atomicWriteJson } from '../src/atomic-write.js';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const MAIN = read('electron/main.js');
const PRELOAD = read('electron/preload.cjs');
const SERVER = read('src/server.js');
const SYSTEM = read('src/routes/system.js');
const slice = (src, from, to) => {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `找不到起点：${from}`);
  const b = src.indexOf(to, a);
  assert.ok(b > a, `找不到终点：${to}`);
  return src.slice(a, b);
};

const TEMP_DIRS = [];
function tempDir(prefix = 'qa-account-deep-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}
process.on('exit', () => {
  for (const dir of TEMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
    catch { /* 临时目录残留无害 */ }
  }
});

/**
 * 从 main.js 抽出账号池 + 注册表函数，在 vm 里执行。截断点选在
 * markAccountOnline 之前，避开模块级 ensureRuntime() 调用（那需要 Electron app）。
 */
function loadAccountVm({ dataDir, fetchImpl, markOnline, imageName, atomicWriteJson: atomicWriteJsonImpl, notifyAccountsChanged: notifyImpl } = {}) {
  const start = MAIN.indexOf("const MAIN_ACCOUNT_ID = 'main';");
  assert.ok(start > 0, '找不到账号池起点');
  const regEnd = MAIN.indexOf('// 账号真的连上 OneBot', start);
  assert.ok(regEnd > start, '找不到账号池截断点');
  const probeStart = MAIN.indexOf('/** 探活失败：', start);
  const probeEnd = MAIN.indexOf('/**\n * 启动某个账号的 worker', probeStart);
  assert.ok(probeStart > regEnd, '找不到 probeAccount 起点');
  assert.ok(probeEnd > probeStart, '找不到 probeAccount 终点');
  // 注册表/账号池一段 + probeAccount 单独一段：中间夹着模块级
  // ensureRuntime() 调用，整段求值会需要 Electron app，必须跳过。
  const chunk = `${MAIN.slice(start, regEnd)}\n${MAIN.slice(probeStart, probeEnd)}`;
  const sandbox = {
    fs,
    path,
    process: {
      env: { QQ_AGENT_ACCOUNT_WORKER: '1', QQ_AGENT_DATA_DIR: dataDir },
      pid: 4242,
      platform: process.platform
    },
    app: { getAppPath: () => APP },
    console,
    URL,
    AbortSignal,
    setTimeout,
    clearTimeout,
    logKey: () => {},
    spawn: () => { throw new Error('vm 测试不允许真的 spawn'); },
    fetch: fetchImpl || (() => Promise.reject(new Error('vm 测试未提供 fetch'))),
    installConsoleRequestAuth: () => {},
    markAccountOnline: markOnline || (() => {}),
    notifyAccountsChanged: typeof notifyImpl === 'function' ? notifyImpl : undefined,
    processImageName: () => imageName || null,
    atomicWriteJson: atomicWriteJsonImpl || atomicWriteJson,
    mainWindow: null,
    core: null,
    quitting: false,
    shuttingDown: false
  };
  vm.createContext(sandbox);
  vm.runInContext(
    `${chunk}\n;globalThis.__accountVm = { readAccountRegistry, readAccountRegistryDetailed, `
      + 'accountRegistryStatus, writeAccountRegistry, migrateLegacyAccounts, initAccountRuntime, ensureRuntime, '
      + 'accountRuntime, accountDataDir, accountEverOnline, probeAccount, workerStatusSnapshot, '
      + 'stopTargetStillAlive, accountLockPid, MAIN_ACCOUNT_ID };',
    sandbox,
    { filename: 'main-account-vm.js' }
  );
  return sandbox.__accountVm;
}

function writeRegistry(dataDir, value, { bom = false } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const text = JSON.stringify(value, null, 2);
  fs.writeFileSync(path.join(dataDir, 'accounts.json'), bom ? `\uFEFF${text}` : text, 'utf8');
}

function readRegistryFile(dataDir) {
  return JSON.parse(fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8'));
}

test('空账号表是用户决定：存在 accounts.json 且 accounts: [] 时绝不迁移 data-2', () => {
  const root = tempDir();
  const dataDir = path.join(root, 'data');
  const legacy = path.join(root, 'data-2');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'config.json'), '{"api":{}}');
  writeRegistry(dataDir, { version: 1, accounts: [] });

  const vmApi = loadAccountVm({ dataDir });
  vmApi.initAccountRuntime();

  assert.deepEqual([...vmApi.accountRuntime.keys()], ['main'], '空表只能有隐式主账号');
  assert.deepEqual(readRegistryFile(dataDir), { version: 1, accounts: [] }, '注册表不能被改写');
  assert.ok(fs.existsSync(legacy), 'data-2 不能被擅自改名/删除');
});

test('注册表缺失时也不会把 data-2.removed-* 隔离目录复活', () => {
  const root = tempDir();
  const dataDir = path.join(root, 'data');
  const removed = path.join(root, 'data-2.removed-20261211-131435');
  fs.mkdirSync(removed, { recursive: true });
  fs.writeFileSync(path.join(removed, 'config.json'), '{}');
  fs.writeFileSync(path.join(removed, '.ever-online'), '2026-12-11T00:00:00.000Z');

  const vmApi = loadAccountVm({ dataDir });
  vmApi.initAccountRuntime();

  assert.deepEqual([...vmApi.accountRuntime.keys()], ['main'], '隔离目录不是账号');
  assert.ok(!fs.existsSync(path.join(root, 'data-2')), '不能创建新的 data-2');
  assert.ok(fs.existsSync(removed), '隔离目录保持原样');
});

test('注册表缺失且 data-2 有 config 时才迁移；写回后 profile 升序、autoStart 默认省略', () => {
  const root = tempDir();
  const dataDir = path.join(root, 'data');
  const legacy = path.join(root, 'data-2');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'config.json'), '{"api":{}}');
  fs.writeFileSync(path.join(legacy, '.ever-online'), '2026-12-11T00:00:00.000Z');

  const vmApi = loadAccountVm({ dataDir });
  vmApi.initAccountRuntime();

  assert.ok(vmApi.accountRuntime.has('acct-2'), '迁移出账号 2');
  assert.equal(vmApi.accountRuntime.get('acct-2').everOnline, true, 'everOnline 只认标记文件');
  const saved = readRegistryFile(dataDir);
  assert.deepEqual(saved.accounts.map((r) => r.profile), [2], '迁移结果落盘');
  assert.equal(saved.accounts[0].autoStart, undefined, '默认 true 不写进文件');
  assert.equal(saved.accounts[0].everOnline, undefined, 'everOnline 不写进注册表');
});

test('注册表：BOM / 名字清洗 / 重复与错 id 过滤 / profile 排序 / autoStart 只写 false', () => {
  const root = tempDir();
  const dataDir = path.join(root, 'data');
  writeRegistry(dataDir, {
    version: 1,
    accounts: [
      { id: 'acct-4', profile: 4, name: '  四\n号  ', autoStart: false },
      { id: 'acct-2', profile: 2, name: '二号' },
      { id: 'acct-2', profile: 2, name: '重复' },
      { id: 'wrong-3', profile: 3, name: '错 id' },
      { id: 'acct-11', profile: 11, name: '越界' },
      { id: 'acct-5', profile: 5, name: '' }
    ]
  }, { bom: true });

  const vmApi = loadAccountVm({ dataDir });
  const rows = vmApi.readAccountRegistry();
  assert.deepEqual(Array.from(rows, (r) => r.profile), [2, 4, 5], '按 profile 升序且过滤重复/错 id/越界');
  assert.equal(rows[0].name, '二号');
  assert.equal(rows[1].name, '四 号', '控制字符/折行压成单空格');
  assert.equal(rows[2].name, '账号 5', '空名字回默认');
  assert.equal(rows[0].autoStart, true, '缺省 autoStart=true');
  assert.equal(rows[1].autoStart, false, '显式 false 保留');

  // 写回时保持升序，且 autoStart=false 才落盘。
  assert.equal(vmApi.writeAccountRegistry(rows), true);
  const saved = readRegistryFile(dataDir);
  assert.deepEqual(saved.accounts.map((r) => r.profile), [2, 4, 5]);
  assert.equal(saved.accounts.find((r) => r.profile === 4).autoStart, false);
  assert.equal(saved.accounts.find((r) => r.profile === 2).autoStart, undefined);
});

test('注册表：UTF-16 LE BOM（旧版记事本）也能读', () => {
  const root = tempDir();
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const json = JSON.stringify({ version: 1, accounts: [{ id: 'acct-2', profile: 2, name: '小号' }] });
  fs.writeFileSync(path.join(dataDir, 'accounts.json'), Buffer.concat([
    Buffer.from([0xFF, 0xFE]),
    Buffer.from(json, 'utf16le')
  ]));

  const vmApi = loadAccountVm({ dataDir });
  const rows = vmApi.readAccountRegistry();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'acct-2');
  assert.equal(rows[0].name, '小号');
});

test('损坏注册表：备份、写回显式空表、不触发 data-2 迁移；下次读取不再当“缺失”', () => {
  const root = tempDir();
  const dataDir = path.join(root, 'data');
  const legacy = path.join(root, 'data-2');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'config.json'), '{}');
  fs.writeFileSync(path.join(dataDir, 'accounts.json'), '{ 坏掉的 JSON', 'utf8');

  const vmApi = loadAccountVm({ dataDir });
  const detail = vmApi.readAccountRegistryDetailed();
  assert.equal(detail.ok, true);
  assert.equal(detail.corrupt, true, '识别为损坏');
  assert.equal(detail.missing, false, '损坏不等于缺失');
  assert.equal(detail.rows.length, 0);
  assert.ok(detail.backup && fs.existsSync(detail.backup), 'registry-status 能拿到备份路径');
  assert.equal(detail.error, '');

  const backups = fs.readdirSync(dataDir).filter((name) => name.startsWith('accounts.json.corrupt-'));
  assert.equal(backups.length, 1, '原文件必须备份一份');
  assert.deepEqual(readRegistryFile(dataDir), { version: 1, accounts: [] }, '写回显式空表');

  const again = vmApi.readAccountRegistryDetailed();
  assert.equal(again.missing, false, '下次启动不能再按“缺失”触发迁移');
  assert.equal(again.corrupt, false);

  // 文件已修复成正常表，但 UI 仍应看到“启动时曾损坏、已自动恢复”。
  const status = vmApi.accountRegistryStatus();
  assert.equal(status.ok, true);
  assert.equal(status.corrupt, true, '恢复后 registry-status 仍要报告曾损坏');
  assert.equal(status.backup, detail.backup, '备份路径跨读取保留');
  assert.equal(status.error, '');
  assert.equal(vmApi.writeAccountRegistry([]), true);
  assert.equal(vmApi.accountRegistryStatus().corrupt, false, '用户成功写一次注册表后清除横幅');

  vmApi.initAccountRuntime();
  assert.deepEqual([...vmApi.accountRuntime.keys()], ['main'], '损坏恢复后不能复活 data-2');
});

test('注册表形状不对（accounts 不是数组）也按损坏处理并备份', () => {
  const root = tempDir();
  const dataDir = path.join(root, 'data');
  writeRegistry(dataDir, { version: 1, accounts: { '2': { id: 'acct-2' } } });

  const vmApi = loadAccountVm({ dataDir });
  const detail = vmApi.readAccountRegistryDetailed();
  assert.equal(detail.ok, true);
  assert.equal(detail.corrupt, true);
  assert.ok(fs.readdirSync(dataDir).some((name) => name.startsWith('accounts.json.corrupt-')));
});

test('运行期注册表损坏：从 accountRuntime 恢复已加载账号，而不是写空', () => {
  const root = tempDir();
  const dataDir = path.join(root, 'data');
  const vmApi = loadAccountVm({ dataDir });
  vmApi.ensureRuntime('acct-2', 2, '小号', false, true);
  vmApi.ensureRuntime('acct-3', 3, '三号', false, false);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'accounts.json'), '{"accounts": [', 'utf8');

  const detail = vmApi.readAccountRegistryDetailed();
  assert.equal(detail.corrupt, true);
  assert.equal(detail.ok, true);
  assert.deepEqual(Array.from(detail.rows, (r) => r.profile), [2, 3],
    '恢复成功的那次读取就要返回 recovered 行，不能给调用方空表');
  assert.equal(detail.rows.find((r) => r.id === 'acct-3').autoStart, false, 'rows 与写回内容一致');
  const saved = readRegistryFile(dataDir);
  assert.deepEqual(saved.accounts.map((r) => r.profile), [2, 3], '运行期账号不能因为一次坏文件被抹掉');
  assert.equal(saved.accounts.find((r) => r.profile === 3).autoStart, false, '自启关闭状态一起恢复');
  const next = vmApi.readAccountRegistry();
  assert.equal(next.length, 2, '恢复后的注册表可继续读写');
});

test('运行期损坏恢复后，add/rename 的写盘基线包含其它账号', () => {
  const root = tempDir();
  const dataDir = path.join(root, 'data');
  const vmApi = loadAccountVm({ dataDir });
  vmApi.ensureRuntime('acct-2', 2, '小号', false, true);
  vmApi.ensureRuntime('acct-3', 3, '三号', false, true);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'accounts.json'), '{ 坏掉的', 'utf8');

  // 触发损坏恢复；调用方拿到的是 recovered 行（而不是可覆盖的空表）。
  const repaired = vmApi.readAccountRegistryDetailed();
  assert.equal(repaired.ok, true);
  assert.deepEqual(Array.from(repaired.rows, (r) => r.profile), [2, 3]);

  // 模拟 addAccount：在恢复行基础上追加 acct-4，不能只剩新行。
  const afterAdd = repaired.rows.slice();
  afterAdd.push({ id: 'acct-4', profile: 4, name: '四号' });
  assert.equal(vmApi.writeAccountRegistry(afterAdd), true);
  assert.deepEqual(readRegistryFile(dataDir).accounts.map((r) => r.profile), [2, 3, 4],
    'add 之后不能丢掉刚恢复的账号');

  // 模拟 renameAccount：改 acct-3 的名字，其它行保持。
  const afterRename = vmApi.readAccountRegistry();
  afterRename.find((r) => r.id === 'acct-3').name = '三号改名';
  assert.equal(vmApi.writeAccountRegistry(afterRename), true);
  const saved = readRegistryFile(dataDir).accounts;
  assert.deepEqual(saved.map((r) => r.profile), [2, 3, 4], 'rename 之后其它账号仍在');
  assert.equal(saved.find((r) => r.id === 'acct-3').name, '三号改名');
});

test('损坏恢复写回失败：ok=false + corrupt，绝不给可覆盖的空表', () => {
  const root = tempDir();
  const dataDir = path.join(root, 'data');
  const vmApi = loadAccountVm({ dataDir, atomicWriteJson: () => false });
  vmApi.ensureRuntime('acct-2', 2, '小号', false, true);
  fs.mkdirSync(dataDir, { recursive: true });
  const corruptText = '{ 坏掉的';
  fs.writeFileSync(path.join(dataDir, 'accounts.json'), corruptText, 'utf8');

  const detail = vmApi.readAccountRegistryDetailed();
  assert.equal(detail.ok, false, '写回失败必须显式失败，禁止调用方继续写盘');
  assert.equal(detail.corrupt, true);
  assert.equal(detail.error, 'restore-failed');
  assert.deepEqual(Array.from(detail.rows, (r) => r.profile), [2], '仍返回内存里可恢复的行');
  assert.equal(fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8'), corruptText,
    '写回失败不能动原坏文件');

  const status = vmApi.accountRegistryStatus();
  assert.equal(status.ok, false);
  assert.equal(status.corrupt, true);
  assert.equal(status.error, 'restore-failed');
});

test('注册表读失败（EISDIR）：ok=false，init 不加载子账号、不迁移、不写盘', () => {
  const root = tempDir();
  const dataDir = path.join(root, 'data');
  const legacy = path.join(root, 'data-2');
  fs.mkdirSync(path.join(dataDir, 'accounts.json'), { recursive: true });
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'config.json'), '{}');

  const vmApi = loadAccountVm({ dataDir });
  const detail = vmApi.readAccountRegistryDetailed();
  assert.equal(detail.ok, false, '读失败必须显式失败');
  assert.equal(detail.rows.length, 0);
  const failedStatus = vmApi.accountRegistryStatus();
  assert.equal(failedStatus.ok, false);
  assert.equal(failedStatus.missing, false);
  assert.equal(failedStatus.corrupt, false);
  assert.equal(failedStatus.error, detail.error, 'registry-status 要能拿到读失败原因');

  vmApi.initAccountRuntime();
  assert.deepEqual([...vmApi.accountRuntime.keys()], ['main'], '读失败不加载子账号');
  assert.ok(fs.statSync(path.join(dataDir, 'accounts.json')).isDirectory(), '不能覆盖/删除原路径');

  // 读失败是瞬时状态：修好文件后下一次读取成功即清除横幅。
  fs.rmdirSync(path.join(dataDir, 'accounts.json'));
  writeRegistry(dataDir, { version: 1, accounts: [] });
  const recovered = vmApi.accountRegistryStatus();
  assert.equal(recovered.ok, true);
  assert.equal(recovered.error, '');
  assert.equal(recovered.corrupt, false);
});

test('启动读失败后 registry-status 自愈：补载账号且只补一次，不启动 worker', () => {
  const root = tempDir();
  const dataDir = path.join(root, 'data');
  // 先用目录占住 accounts.json，模拟启动时读失败（EISDIR）。
  fs.mkdirSync(path.join(dataDir, 'accounts.json'), { recursive: true });
  let notified = 0;
  const vmApi = loadAccountVm({
    dataDir,
    notifyAccountsChanged: () => { notified += 1; }
  });

  assert.equal(vmApi.initAccountRuntime(), false, '启动时必须明确返回读失败');
  assert.deepEqual([...vmApi.accountRuntime.keys()], ['main'], '失败时只加载主账号');

  // 文件仍不可读：状态轮询不能误触发补载，也不能通知列表。
  const stillBroken = vmApi.accountRegistryStatus();
  assert.equal(stillBroken.ok, false);
  assert.equal(notified, 0);

  // 文件恢复可读，且带两个子账号。
  fs.rmdirSync(path.join(dataDir, 'accounts.json'));
  writeRegistry(dataDir, {
    version: 1,
    accounts: [
      { id: 'acct-2', profile: 2, name: '账号 2' },
      { id: 'acct-3', profile: 3, name: '账号 3', autoStart: false }
    ]
  });

  const recovered = vmApi.accountRegistryStatus();
  assert.equal(recovered.ok, true);
  assert.equal(recovered.error, '', '读失败横幅应清除');
  assert.deepEqual([...vmApi.accountRuntime.keys()].sort(), ['acct-2', 'acct-3', 'main'],
    '后续读成功要补载子账号');

  const two = vmApi.accountRuntime.get('acct-2');
  assert.equal(two.workerState, 'stopped', '补载只 ensureRuntime，不能自动启动 worker');
  assert.equal(two.worker, null);
  assert.equal(two.startPromise, null);
  assert.equal(two.autoStart, true);
  assert.equal(vmApi.accountRuntime.get('acct-3').autoStart, false, '注册表里的自启开关要保留');
  assert.equal(notified, 1, '补载完成后通知一次列表刷新');

  // 再轮询一次：标志已清，不重复补载/通知，运行期也不重复插入。
  vmApi.accountRegistryStatus();
  assert.equal(notified, 1, '只补载一次');
  assert.equal(vmApi.accountRuntime.size, 3);
});

test('注册表原子写失败：返回 false、清掉临时文件、不动旧档', () => {
  const writeFn = slice(MAIN, 'function writeAccountRegistry(', '// 主程序实例的 data-2');
  assert.ok(writeFn.includes('atomicWriteJson(file'), '复用全项目唯一的原子写实现');
  const root = tempDir();
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(dataDir, 'accounts.json'), { recursive: true });   // 目标被目录占住

  const vmApi = loadAccountVm({ dataDir });
  const ok = vmApi.writeAccountRegistry([{ id: 'acct-2', profile: 2, name: '账号 2' }]);
  assert.equal(ok, false, '写失败必须返回 false');
  const leftovers = fs.readdirSync(dataDir).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, [], '失败不能留下 .tmp');
  assert.ok(fs.statSync(path.join(dataDir, 'accounts.json')).isDirectory(), '旧档（这里是被占的目录）不能被替换');
});

test('probeAccount 从 /api/status 的 onebot.self 读取 QQ 号/昵称（接口真实形状）', () => {
  const root = tempDir();
  const dataDir = path.join(root, 'data');
  const accountDir = `${dataDir}-2`;
  fs.mkdirSync(accountDir, { recursive: true });
  fs.writeFileSync(path.join(accountDir, 'console-port'), '3410', 'utf8');
  fs.writeFileSync(path.join(accountDir, 'console-token'), 'tok-test', 'utf8');
  let marked = 0;
  const vmApi = loadAccountVm({
    dataDir,
    markOnline: () => { marked += 1; },
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        dataDir: accountDir,
        onebot: { connected: true, self: { userId: 10001, nickname: '小号甲' } },
        paused: true,
        protocol: { wsUrl: 'ws://127.0.0.1:3201', httpUrl: 'http://127.0.0.1:3200' }
      })
    })
  });
  const entry = vmApi.ensureRuntime('acct-2', 2, '账号 2', false, true);
  const result = vmApi.probeAccount(entry);
  return result.then((data) => {
    assert.ok(data, '探测成功');
    assert.equal(entry.selfId, '10001', 'selfId 必须来自 onebot.self.userId');
    assert.equal(entry.nickname, '小号甲', '昵称必须来自 onebot.self.nickname');
    assert.equal(entry.workerState, 'online');
    assert.equal(entry.paused, true);
    assert.equal(marked, 1, '已连接时落 ever-online 标记');
  });
});

test('probeAccount 遇到 removing 立即返回 null，不发请求也不回写', async () => {
  const root = tempDir();
  const dataDir = path.join(root, 'data');
  let fetches = 0;
  const vmApi = loadAccountVm({
    dataDir,
    fetchImpl: async () => { fetches += 1; throw new Error('不应该请求'); }
  });
  const entry = vmApi.ensureRuntime('acct-3', 3, '账号 3', false, true);
  entry.removing = true;
  assert.equal(await vmApi.probeAccount(entry), null);
  assert.equal(fetches, 0);
});

test('probeAccount 的旧响应不能把刚停掉的账号写回 online', async () => {
  const root = tempDir();
  const dataDir = path.join(root, 'data');
  const accountDir = `${dataDir}-2`;
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  const vmApi = loadAccountVm({
    dataDir,
    fetchImpl: async () => {
      await gate;
      return {
        ok: true,
        json: async () => ({
          dataDir: accountDir,
          onebot: { connected: true, self: { userId: 10001, nickname: '小号甲' } }
        })
      };
    }
  });
  const entry = vmApi.ensureRuntime('acct-2', 2, '账号 2', false, true);
  entry.workerPort = 3410;
  entry.workerToken = 'tok-test';
  const pending = vmApi.probeAccount(entry);
  // 模拟 stopAccount：先推进 startEpoch，再让旧 HTTP 响应回来。
  entry.startEpoch = (entry.startEpoch || 0) + 1;
  release();
  assert.equal(await pending, null, '旧代次的探活结果必须作废');
  assert.equal(entry.selfId, '', '不能回写 QQ 号');
  assert.equal(entry.workerState, 'stopped', '不能把已停账号写回 online');
});

test('probeAccount 单次失败不降级；连续 3 次才把确认死亡的账号降级', async () => {
  const root = tempDir();
  const dataDir = path.join(root, 'data');
  const accountDir = `${dataDir}-2`;
  let calls = 0;
  const vmApi = loadAccountVm({
    dataDir,
    fetchImpl: async () => {
      calls += 1;
      return { ok: false, status: 401 };
    }
  });
  const entry = vmApi.ensureRuntime('acct-2', 2, '账号 2', false, true);
  entry.workerState = 'online';
  entry.workerPort = 3410;
  entry.workerToken = 'tok-test';

  assert.equal(await vmApi.probeAccount(entry), null);
  assert.equal(entry.workerState, 'online', '一次 401 不能降级 live 账号');
  assert.equal(entry.probeFailures, 1);
  assert.match(entry.probeError, /401/);

  await vmApi.probeAccount(entry);
  assert.equal(entry.workerState, 'online', '第二次失败仍不能降级');
  assert.equal(entry.probeFailures, 2);

  await vmApi.probeAccount(entry);
  assert.equal(entry.workerState, 'error', '连续 3 次失败才确认死亡');
  assert.equal(entry.probeFailures, 3);
  assert.ok(calls >= 3);
});

test('probeAccount child 仍活着时失败只记 probeError，不把 online 降级', async () => {
  const root = tempDir();
  const dataDir = path.join(root, 'data');
  const vmApi = loadAccountVm({
    dataDir,
    fetchImpl: async () => ({ ok: false, status: 500 })
  });
  const entry = vmApi.ensureRuntime('acct-2', 2, '账号 2', false, true);
  entry.workerState = 'online';
  entry.worker = { exitCode: null };   // 活着的子进程：不能仅凭探活失败降级
  entry.workerPort = 3410;
  entry.workerToken = 'tok-test';
  assert.equal(await vmApi.probeAccount(entry), null);
  assert.equal(entry.workerState, 'online', 'child 活着时必须保持 live');
  assert.equal(entry.probeFailures, 1);
  assert.match(entry.probeError, /500/);
});

test('probeAccount 并发晚到的失败不能覆盖已经成功的探活', async () => {
  const root = tempDir();
  const dataDir = path.join(root, 'data');
  const accountDir = `${dataDir}-2`;
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const vmApi = loadAccountVm({
    dataDir,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        await gate;
        throw new Error('探活超时');
      }
      return {
        ok: true,
        json: async () => ({ dataDir: accountDir, onebot: { connected: true, self: { userId: 10001 } } })
      };
    }
  });
  const entry = vmApi.ensureRuntime('acct-2', 2, '账号 2', false, true);
  entry.workerState = 'online';
  entry.workerPort = 3410;
  entry.workerToken = 'tok-test';

  const slowFailure = vmApi.probeAccount(entry); // 先发出，稍后失败
  await Promise.resolve();
  const fastSuccess = vmApi.probeAccount(entry); // 后发出，先成功
  await fastSuccess;
  assert.equal(entry.workerState, 'online');
  release();
  assert.equal(await slowFailure, null, '旧失败响应必须被成功代次作废');
  assert.equal(entry.workerState, 'online', '晚到的失败不能覆盖成功');
  assert.equal(entry.probeFailures, 0);
  assert.equal(entry.probeError, '');
});

test('workerStatusSnapshot 区分 reachable/ours；停止确认只认自己的 worker', async () => {
  const root = tempDir();
  const dataDir = path.join(root, 'data');
  const accountDir = `${dataDir}-2`;
  let call = 0;
  const vmApi = loadAccountVm({
    dataDir,
    fetchImpl: async () => {
      call += 1;
      if (call === 1) return { ok: false, status: 401 };
      if (call === 2) {
        return {
          ok: true,
          json: async () => ({ dataDir: `${dataDir}-9`, onebot: { connected: false } })
        };
      }
      if (call === 3) throw new Error('连接被拒绝');
      return {
        ok: true,
        json: async () => ({ dataDir: accountDir, onebot: { connected: false } })
      };
    }
  });
  const entry = vmApi.ensureRuntime('acct-2', 2, '账号 2', false, true);
  entry.workerPort = 3410;
  entry.workerToken = 'tok-test';

  const rejected = await vmApi.workerStatusSnapshot(entry, 500);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reachable, true, 'HTTP 应答说明端口仍有人');
  assert.equal(rejected.ours, false, '401 不能证明是自己的 worker');
  assert.equal(vmApi.stopTargetStillAlive({ child: null, status: rejected, lockAlive: false }), false,
    '401 + 无 child/锁：不能阻止停止/remove');

  const mismatch = await vmApi.workerStatusSnapshot(entry, 500);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reachable, true);
  assert.equal(mismatch.ours, false, 'dataDir 不匹配不是本账号 worker');
  assert.equal(vmApi.stopTargetStillAlive({ child: null, status: mismatch, lockAlive: false }), false,
    '端口上是别的账号/服务：按已停处理');

  const refused = await vmApi.workerStatusSnapshot(entry, 500);
  assert.equal(refused.ok, false);
  assert.equal(refused.reachable, false, '连接拒绝才是不可达');
  assert.equal(refused.ours, false);
  assert.equal(vmApi.stopTargetStillAlive({ child: null, status: refused, lockAlive: false }), false,
    '端口无人应答：按已停处理');

  const good = await vmApi.workerStatusSnapshot(entry, 500);
  assert.equal(good.ok, true);
  assert.equal(good.reachable, true);
  assert.equal(good.ours, true, '200 + dataDir 匹配才算自己的 worker');
  assert.equal(vmApi.stopTargetStillAlive({ child: null, status: good, lockAlive: false }), true,
    '自己的 worker 仍在应答：不能当已停');

  assert.equal(vmApi.stopTargetStillAlive({ child: { exitCode: null }, status: refused, lockAlive: false }), true,
    '自己的 child 仍活着也算 alive');
  assert.equal(vmApi.stopTargetStillAlive({ child: null, status: refused, lockAlive: true }), true,
    '自己的锁 PID 仍活着也算 alive');
});

test('接口契约：/api/status 的身份信息确实在 onebot.self 下', () => {
  assert.match(SYSTEM, /self: onebot\.selfInfo \? \{ userId: onebot\.selfId, nickname: onebot\.selfNickname \} : null/,
    'probeAccount 必须按这个形状读取；改接口时同步改 probeAccount');
});

test('写注册表的调用点必须用 detailed 读取并在读失败时放弃修改', () => {
  for (const [name, fn, end] of [
    ['addAccount', 'async function addAccount()', '\n}\n\n/**\n * 空壳可复用'],
    ['removeAccount', 'async function removeAccount(', '/** 移除流程的补偿'],
    ['renameAccount', 'function renameAccount(', '/** 移除账号时把 data-N 改名隔离'],
    ['setAccountAutoStart', 'function setAccountAutoStart(', '/** 暂停/恢复当前正在用的账号']
  ]) {
    const seg = slice(MAIN, fn, end);
    assert.ok(seg.includes('readAccountRegistryDetailed()'), `${name} 必须区分读失败`);
    assert.ok(seg.includes("reason: 'read'"), `${name} 读失败要明确返回 read`);
    assert.ok(seg.includes('reg.corrupt'), `${name} 损坏文件不能在本次修改里被覆盖`);
    assert.ok(!/readAccountRegistry\(\)/.test(seg), `${name} 不能再拿吞异常的空表去写盘`);
  }
});

test('worker 启停有取消代次：stop 先作废在途启动，start 在等待点检查', () => {
  const start = slice(MAIN, 'function startAccount(id)', 'async function stopAccount(entry)');
  assert.ok(start.includes('entry.startEpoch = epoch'), '每次启动分配代次');
  assert.ok(start.includes('startAccountInner(entry, epoch)'), '代次传入启动流程');
  assert.ok(start.includes('entry.startEpoch !== epoch'), '启动流程检查取消');
  assert.ok(start.includes('entry.removing') && start.includes('entry.stopping'), '移除/停止中都必须取消');
  assert.ok(start.includes('if (!canceled()) entry.workerState = \'error\''), 'spawn 失败只在未取消时改状态');
  assert.ok(start.includes('reapChild()'), '取消/超时都要收进程');

  const stop = slice(MAIN, 'async function stopAccount(entry)', 'async function listAccounts()');
  assert.ok(stop.includes('entry.startEpoch = (entry.startEpoch || 0) + 1'), '停止先作废在途启动');
  assert.ok(stop.includes('entry.stopping = true'), '停止期间拒绝新启动');
  assert.ok(stop.includes('const pendingStart = entry.startPromise'), '捕获在途启动');
  assert.ok(stop.includes('Promise.race([pendingStart.catch'), '等启动收尾再拆窗口');
  assert.ok(stop.includes('entry.stopEpoch === stopToken'), '并发 stop 只有最后一次清状态');
  assert.ok(stop.includes('ACCOUNT_STOP_GRACE_MS'), '单账号停止给 worker 真正的落盘宽限');
  assert.ok(stop.includes('workerStatusSnapshot'), '停止结束前做最终可达性确认');
  assert.ok(stop.includes('stopTargetStillAlive'), '最终存活只认 child / 锁 PID / ours');
  assert.ok(!stop.includes('alive = status.reachable'), '端口有人应答不能算本账号存活');
  assert.ok(stop.includes('console-token'), '停止前刷新轮换后的控制台令牌/端口');
  assert.ok(stop.includes('accountLockPid(entry.profile)'), '收养 worker 按锁 PID 停，且核对镜像名');
  assert.ok(stop.includes('entry.logStream?.end()'), '停止时先关 worker.log，避免移除目录 EBUSY');
  assert.ok(stop.includes("reason: 'busy'"), '未确认死亡不能返回成功');
  assert.ok(stop.includes("entry.workerState = 'error'"), '未确认停止保持 error，不标记 stopped');
  assert.ok(!stop.includes('await pocSleep(1200)'), '不能再用固定 1.2s 就 assumed stopped');

  const startAlive = slice(MAIN, 'async function startAccountInner(entry, epoch)', 'async function stopAccount(entry)');
  assert.ok(startAlive.includes('entry.worker && entry.worker.exitCode === null'), '识别活 child');
  assert.ok(startAlive.includes("entry.workerState === 'online' || entry.workerState === 'running'"),
    '活 child 仍 live 时才认为启动已满足');
  assert.ok(startAlive.includes('启动不可达') || startAlive.includes('probeError'),
    '活 child 不可达要返回失败/错误，不能假成功');
});

test('锁定 PID 兜底：v1 纯 PID 锁能识别，镜像名被无关进程复用时不误杀', () => {
  const root = tempDir();
  const dataDir = path.join(root, 'data');
  const dir3 = `${dataDir}-3`;
  fs.mkdirSync(dir3, { recursive: true });
  fs.writeFileSync(path.join(dir3, 'qq-agent.lock'), '12345', 'utf8');

  const v1 = loadAccountVm({ dataDir });
  assert.equal(v1.accountLockPid(3), 12345, 'v1 纯 PID 文本也要能读到');

  fs.writeFileSync(path.join(dir3, 'qq-agent.lock'), JSON.stringify({
    pid: 54321, image: 'node.exe'
  }), 'utf8');
  const mismatch = loadAccountVm({ dataDir, imageName: 'evil.exe' });
  assert.equal(mismatch.accountLockPid(3), 0, 'PID 已被别的镜像复用，拒绝强杀');
  const sameImage = loadAccountVm({ dataDir, imageName: 'node.exe' });
  assert.equal(sameImage.accountLockPid(3), 54321, '镜像一致才允许强杀');
});

test('退出清理作废在途启动，并等待 startPromise；强杀兜底核对锁身份', () => {
  const stopAll = slice(MAIN, 'function stopWorkersGracefully(', '// 退出主程序时把后台号一起收掉');
  assert.ok(stopAll.includes('entry.startEpoch = (entry.startEpoch || 0) + 1'), '退出时作废在途启动');
  assert.ok(stopAll.includes('const pendingStarts = entries.map((entry) => entry.startPromise)'), '收集在途启动');
  assert.ok(stopAll.includes('for (const start of pendingStarts)'), '等待在途启动收尾');
  assert.ok(stopAll.includes('const deadline = Date.now() + Math.max(500, Number(ms) || 0)'), '退出清理用单一 deadline');
  assert.ok(MAIN.includes('stopWorkersGracefully(8000)'), 'before-quit 给 worker 8s 宽限');
  assert.ok(MAIN.includes('const STOP_TIMEOUT_MS = 16000'), '退出总预算覆盖 worker flush');
  assert.ok(stopAll.includes('Math.min(5000, remaining())'), '收养 worker 也给有意义宽限');

  const kill = slice(MAIN, 'function killPocOnQuit()', "app.on('will-quit', killPocOnQuit)");
  assert.ok(kill.includes('accountLockPid(entry.profile)'), '强杀前核对锁里的进程镜像');
  assert.ok(!kill.includes('killPidTree(lock?.pid)'), '不能直接按未核对的锁 PID 强杀');

  const helper = slice(MAIN, 'function accountLockPid(profile)', 'function accountEverOnlineFile');
  assert.ok(helper.includes("String(lock?.image || '').trim().toLowerCase()"), '读取锁里的镜像名');
  assert.ok(helper.includes('processImageName(pid)'), '核对当前 PID 的镜像');
  assert.ok(helper.includes('if (image && image !== want) return 0'), 'PID 被无关程序复用时拒绝强杀');
});

test('主窗口导航只认自己的控制台端口，不能跳到账号 worker 的 origin', () => {
  const guard = slice(MAIN, 'const isConsoleEntryUrl = (raw) =>', '/**\n * 子框架只允许同源');
  assert.ok(guard.includes('localConsolePort'), '主窗口必须按自己的端口过滤');
  assert.ok(guard.includes("new URL(String(raw)).port"), '按 URL 端口精确比对');
  assert.ok(!/return p === '\/' \|\| p === '\/index\.html';\s*\n\};/.test(guard), '不能只比 pathname');

  const sub = slice(MAIN, 'const isAllowedSubframeUrl = (raw) =>', '// 外部链接白名单');
  assert.ok(sub.includes('localConsolePort'), '面板子框架也必须钉在自己端口');
  assert.ok(sub.includes("new URL(s).port"), '子框架按端口拒绝跨账号面板页');
});

test('切号前端到端状态：已在前台也更新 active/任务栏；removing 直接拒绝', () => {
  const show = slice(MAIN, 'async function showConsoleWindow(id', 'async function switchToAccount(');
  assert.ok(show.includes('if (gen && gen !== accountSwitchGen) return false'), '入口先校验代次');
  assert.ok(show.includes('!entry || entry.removing'), '移除中的账号不能切');
  assert.ok(show.includes('activeAccountId = targetId'), '前台快路径也要更新 activeAccountId');
  assert.ok(show.includes('activeConsoleWindow = target'), '前台快路径也要更新 activeConsoleWindow');
  assert.ok(/target\.setSkipTaskbar\(false\);[\s\S]{0,80}target\.show\(\)/.test(show),
    '前台快路径要恢复任务栏按钮');
  assert.ok(/syncWindowPlacement\(target, from\);[\s\S]{0,160}target\.setSkipTaskbar\(false\)/.test(show),
    '隐藏的同一窗口也要恢复任务栏按钮');
  assert.ok(show.includes('if (target.isMinimized()) target.restore()'), '最小化的账号窗口切回时要还原');
  assert.ok(show.includes('if (!ok || entry.removing) return false'), '启动后再次核对 removing');
});

test('移除账号：removing 闸门 + 读失败/写失败都回滚隔离目录', () => {
  const remove = slice(MAIN, 'async function removeAccount(', '/** 一键接入');
  assert.ok(remove.includes('entry.removing = true'), '进入移除先置闸门');
  assert.ok(remove.includes('accountSwitchGen += 1'), '移除也作废在途切号/接入');
  assert.ok(remove.includes('const reg = readAccountRegistryDetailed()'), '写前区分读失败');
  assert.ok(remove.includes("reason: 'read'"), '读失败明确返回 read');
  assert.ok((remove.match(/rollbackQuarantine\(q, entry.profile\)/g) || []).length >= 2,
    '读失败与写失败都要回滚');
  assert.ok(remove.includes('stopResult.ok === false'), '停止未确认时中止移除');
  assert.ok(remove.indexOf('stopResult.ok === false') < remove.indexOf('quarantineAccountData('),
    '停止确认必须发生在隔离数据目录之前');
  assert.ok(remove.includes('if (accountRuntime.get(entry.id) === entry) entry.removing = false'),
    '失败路径必须解除 removing');
});

test('新增账号：注册表写失败要回收本次新建的运行期空壳', () => {
  const add = slice(MAIN, 'async function addAccount()', 'function isMainFrameIpc(');
  assert.ok(add.includes('const reg = readAccountRegistryDetailed()'), '读失败不能写盘');
  assert.ok(add.includes('const wasRegistered = regRows.some'), '记录是否原本已注册');
  assert.ok(add.includes('if (!wasRegistered) accountRuntime.delete(id)'), '写失败回收新空壳');
  assert.ok(/entry\.workerState === 'stopped' \|\| entry\.workerState === 'error'/.test(add),
    '复用条件保留在 add 作用域');
  assert.ok(add.includes('entry.startPromise') && add.includes('entry.worker.exitCode === null'),
    '有在途启动/存活子进程的空壳不能复用');
});

test('账号窗口：销毁后回收 active；30x 子框架面板也登记 frameId', () => {
  const trayShow = slice(MAIN, 'function showWindow()', 'function buildTrayMenu()');
  assert.ok(trayShow.includes('!activeEntry.window || activeEntry.window.isDestroyed()'),
    '当前子账号窗口没了，托盘唤出前要先把 active 收回主账号');
  assert.ok(trayShow.includes('if (active === mainWindow) windowHidden = false;'),
    '子账号前台时不能清主窗口的 windowHidden（主窗重建会抢焦点）');
  const win = slice(MAIN, 'async function ensureAccountWindowInner(entry)', 'function syncWindowPlacement(');
  assert.ok(win.includes("accWin.on('closed'"), 'closed 回收');
  assert.ok(win.includes('activeAccountId = MAIN_ACCOUNT_ID'), '销毁当前账号窗口回主账号');
  assert.ok(win.includes('entry.windowPort = 0'), 'closed 清窗口端口');
  assert.ok(/will-redirect', \(event, url, _isInPlace, isMainFrame, frameProcessId, frameRoutingId\)/.test(win),
    'will-redirect 参数顺序与 will-frame-navigate 一致');
  assert.ok(win.includes("accWin.webContents.on('will-redirect'"), '保留重定向守卫');
  assert.ok(win.includes('registerPanelFrame(accWcId, url, frameProcessId, frameRoutingId)'),
    '重定向进面板按本窗口登记 @data 身份');
  assert.ok(win.includes('clearPanelFrames(accWcId)'), '账号窗口关闭清自己的 frame 映射');
});

test('panelFrameIds 按 webContentsId 隔离；主窗口重建不清账号窗口映射', () => {
  const key = slice(MAIN, 'const panelFrameKey =', 'function panelFrameIdFor');
  assert.ok(key.includes('webContentsId'), '复合键带 webContentsId');
  const helpers = slice(MAIN, 'function panelFrameIdFor(', 'let mainPanelFrameOwnerId');
  assert.ok(helpers.includes('panelFrameIds.get(panelFrameKey'), '@data 查询按窗口取');
  assert.ok(helpers.includes('panelFrameIds.set(panelFrameKey'), '导航登记按窗口写');
  assert.ok(helpers.includes('panelFrameIds.delete(panelFrameKey'), '拦截清理按窗口删');
  assert.ok(helpers.includes('clearPanelFrames'), '提供按窗口批量清理');
  const create = slice(MAIN, 'function createWindow(port)', 'const winOpts =');
  assert.ok(create.includes('clearPanelFrames(mainPanelFrameOwnerId)'), '主窗口重建只清旧主窗口');
  assert.ok(!create.includes('panelFrameIds.clear()'), '不能清掉账号窗口的面板身份');
  const mainRedirect = slice(MAIN, "mainWindow.webContents.on('will-redirect'", '// 2026-11-27 BUGHUNT-X4');
  assert.ok(mainRedirect.includes('registerPanelFrame(ownerWcId'), '主窗口 30x 子框架也登记');
});

test('worker 退出链：统一 shutdown、父 PID watchdog 走同一闸门、有硬超时', () => {
  assert.ok(SERVER.includes('function shutdown(reason)'), '统一退出函数');
  assert.ok(SERVER.includes('const STOP_HARD_TIMEOUT_MS = 15_000'), '停止卡死有硬超时');
  assert.ok(SERVER.includes('const hardTimer = setTimeout(() =>'), '硬超时定时器');
  assert.ok(SERVER.includes('appRef?.stop?.()'), '仍走 app.stop()');
  assert.ok(SERVER.includes("'app.quit': () => shutdown('收到 /api/app/quit')"), '路由走 shutdown');
  assert.ok(SERVER.includes("shutdown('父进程已不存在')"), 'watchdog 不再绕开 stopping 闸门');
  assert.ok(/process\.on\('SIGINT', \(\) => \{ shutdown\('SIGINT'\); \}\)/.test(SERVER), 'SIGINT 走 shutdown');
  assert.ok(/process\.on\('SIGTERM', \(\) => \{ shutdown\('SIGTERM'\); \}\)/.test(SERVER), 'SIGTERM 走 shutdown');
  assert.ok(!SERVER.includes('workerQuitRequested'), '旧的一次性标记已被 stopping 取代');
});

test('IPC 归属判断在窗口销毁竞态下不抛', () => {
  const fn = slice(MAIN, 'function isMainWindowIpc(event)', "ipcMain.handle('accounts:list'");
  assert.ok(fn.includes('try {'), '窗口/渲染进程正在销毁时不能抛到 IPC');
  assert.ok(fn.includes('catch { return false; }'));
});

test('账号窗口调不透明度不能污染主窗口的 WS_EX_LAYERED 状态', () => {
  const handler = slice(MAIN, "ipcMain.handle('win:set-opacity'", "ipcMain.handle('ui:pick-bg-image'");
  assert.ok(handler.includes('if (win === mainWindow)'), 'mainWinLayered 只跟随主窗口');
  assert.ok(handler.includes('accountWinLayered'), '账号窗口有自己的分层状态');
  assert.ok(handler.includes('if (op >= 1 && !mainWinLayered) return true;'), '保留 R46 的 1.0 短路');
});

test('worker 日志管道：出错/无日志文件时也要把 stdout/stderr 读空', () => {
  const start = slice(MAIN, 'async function startAccountInner(entry, epoch)', 'async function stopAccount(entry)');
  assert.ok(start.includes('logStream.on(\'error\''), 'WriteStream 错误必须有监听器');
  assert.ok(start.includes('child.stdout?.unpipe(logStream)'), '出错后解除 pipe');
  assert.ok(start.includes('child.stdout?.resume()'), '出错后恢复读取，避免管道背压卡死 worker');
  assert.ok(/} else \{[\s\S]{0,220}child\.stdout\?\.resume\(\)/.test(start),
    '没有日志文件时同样要读空管道');
});

test('列表探活并行，降级由 probeAccount 连续失败策略负责', () => {
  const list = slice(MAIN, 'async function listAccounts()', 'function pocWindowBounds()');
  assert.ok(list.includes('await Promise.all(subEntries.map'), '账号探活并行');
  assert.ok(list.includes('await probeAccount(entry)'), '列表只做探活');
  assert.ok(!list.includes("entry.workerState = 'error'"), '列表不能一次失败就直接降级');
});

test('账号 IPC 新契约：switch invoke + registry-status + busy/probe 字段', () => {
  assert.ok(MAIN.includes("ipcMain.handle('accounts:switch'"), 'switch 改为 invoke');
  assert.ok(!MAIN.includes("ipcMain.on('accounts:switch'"), '旧 send 入口已清掉');
  assert.ok(PRELOAD.includes("switchAccount: (id) => ipcRenderer.invoke('accounts:switch'"), 'preload 用 invoke');
  const switchFn = slice(MAIN, 'async function switchToAccount(', '/**\n * 还能不能新增');
  assert.ok(switchFn.includes("reason: 'busy'") && switchFn.includes("'busy' : 'start'"),
    'switch 失败返回 busy/start');
  for (const reason of ["reason: 'not-found'", "reason: 'stale'", "reason: 'window'"]) {
    assert.ok(switchFn.includes(reason), `switch 失败返回 ${reason}`);
  }
  assert.ok(switchFn.includes("'start'"), 'switch 启动失败有 start reason');
  assert.ok(MAIN.includes("ipcMain.handle('accounts:registry-status'"), '注册表状态 IPC');
  assert.ok(PRELOAD.includes('registryStatus: () => ipcRenderer.invoke(\'accounts:registry-status\')'), 'preload registryStatus');
  const regHandler = slice(MAIN, "ipcMain.handle('accounts:registry-status'", "ipcMain.handle('accounts:start'");
  assert.ok(regHandler.includes('accountRegistryStatus()'), 'registry-status 复用带缓存的损坏状态');
  const reg = slice(MAIN, 'function accountRegistryStatus()', 'function writeAccountRegistry(');
  for (const field of ['ok:', 'missing:', 'corrupt:', 'backup:', 'error:']) {
    assert.ok(reg.includes(field), `registry-status 返回 ${field}`);
  }
  assert.ok(reg.includes('accountRegistryIssue'), '恢复后仍报告“曾损坏”');
  assert.ok(reg.includes("kind === 'corrupt'"), '只保留损坏横幅，读取类瞬时错误可清除');
  const list = slice(MAIN, 'async function listAccounts()', 'function pocWindowBounds()');
  for (const field of ['busy:', 'stopping:', 'removing:', 'starting:', 'probeError:', 'probeFailures:']) {
    assert.ok(list.includes(field), `listAccounts 暴露 ${field}`);
  }
});

test('账号 IPC 新契约：preload 暴露 registryStatus', () => {
  assert.ok(PRELOAD.includes('registryStatus:'), 'preload registryStatus 存在');
});

test('空账号表 boot：不拉起任何子账号（单账号默认路径）', () => {
  const boot = slice(MAIN, '      initAccountRuntime();', '    if (!activeConsoleWindow');
  assert.ok(boot.includes('if (!entry.everOnline) continue;'), '从未上线的空壳不自启');
  assert.ok(boot.includes('if (entry.autoStart === false) continue;'), '用户关掉自启的不拉起');
  assert.ok(boot.includes('if (quitting || shuttingDown) break;'), '退出中停止继续拉起');
  assert.ok(boot.includes('if (!accountRegistryLoadFailed) setTimeout'), '启动读失败时不能补自动拉起');
});
