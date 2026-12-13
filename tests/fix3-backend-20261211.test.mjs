// 后端深挖第二轮 5 条缺陷的回归网（2026-12-11，修复代理 A）。
// DA-1 手动单价缓存价 0 / DB-2 /api/plugin-tool 绕过可用性 /
// DB-3 protocol-launcher stop 后 3 秒假报运行中 / DB-4 Teredo SSRF /
// DB-5 目录导入误拒 `..` 开头文件名。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fix3-backend-'));
process.env.QQ_AGENT_DATA_DIR = TMP; // 必须在任何业务模块被 import 之前设定
// 2026-12-12：DB-5 的 importPath 会把探针导入**真实 skills 目录**（技能目录不跟随
// QQ_AGENT_DATA_DIR），每次跑测试生成一个 src-module_N，累积了 24 个垃圾技能卡。
// 这里统一登记并在收尾删除，防止测试污染安装目录。
const importedSkillDirs = [];
after(() => {
  for (const d of importedSkillDirs) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 8 }); } catch { /* ignore */ }
  }
  try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 8 }); } catch { /* ignore */ }
});

// ── DA-1 ────────────────────────────────────────────────────────────────
test('DA-1：手动单价模式显式 priceCachedPerM=0 不再被吞成输入价', async () => {
  const { resolveModelPrice } = await import('../src/model-prices.js');
  const base = { useOfficialPrice: false, priceInputPerM: 1, priceOutputPerM: 4 };
  const zero = resolveModelPrice('m', { api: { ...base, priceCachedPerM: 0 } });
  assert.equal(zero.source, 'manual');
  assert.equal(zero.cached, 0, '显式 0 必须保留，不能回退成 fi=1');
  // 未设置（undefined / null / ''）仍按输入价兜底
  for (const v of [undefined, null, '']) {
    const r = resolveModelPrice('m', { api: { ...base, priceCachedPerM: v } });
    assert.equal(r.cached, 1, `未设置值 ${String(v)} 应回退成 fi`);
  }
  const half = resolveModelPrice('m', { api: { ...base, priceCachedPerM: 0.5 } });
  assert.equal(half.cached, 0.5, '正常非零值不受影响');
});

// ── DB-4 ────────────────────────────────────────────────────────────────
test('DB-4：Teredo 2001::/32 一律按私网处理（fail-closed）', async () => {
  const { isPrivateIp } = await import('../src/safe-fetch.js');
  for (const ip of [
    '2001:0:4136:e378:8000:fffe:3fff:fdd2', // 样本：末 32 位取反 = 192.0.2.45
    '2001:0:4136:e378:8000:fffe:ffff:ffff', // 取反 = 0.0.0.0
    '2001::1'                                 // WHATWG 归一后的压缩写法
  ]) {
    assert.equal(isPrivateIp(ip), true, `${ip} 属 Teredo，必须判私网`);
  }
  // 既有判定不能破坏
  assert.equal(isPrivateIp('2001:db8::1'), true, '文档网段');
  assert.equal(isPrivateIp('2001:4860:4860::8888'), false, '公网 IPv6  unaffected');
  assert.equal(isPrivateIp('2002:7f00:0001::'), true, '6to4 内嵌 127.0.0.1');
  assert.equal(isPrivateIp('2002:0808:0808::'), false, '6to4 内嵌公网');
  assert.equal(isPrivateIp('64:ff9b::7f00:1'), true, 'NAT64 内嵌私网');
});

// ── DB-2 ────────────────────────────────────────────────────────────────
test('DB-2：/api/plugin-tool 执行前必须经过 getToolAvailability', async () => {
  const { updateConfig } = await import('../src/config.js');
  const { registerTool, unregisterTool } = await import('../src/tool-registry.js');
  const { skillsRoutes } = await import('../src/routes/skills.js');

  let executed = 0;
  registerTool({
    id: 'sticker__note', name: 'note', category: 'sticker',
    execute: async () => { executed += 1; return { content: 'ok' }; }
  });
  try {
    const routes = skillsRoutes(
      { keyEndpointAllowed: () => true },
      { bodyOf: async () => ({ name: 'sticker__note', args: {} }) }
    );
    const route = routes.find((r) => r.pattern === '/api/plugin-tool');
    assert.ok(route, '缺少 /api/plugin-tool 路由');
    const call = () => route.handler({
      req: {}, res: {},
      json: (_res, code, body) => ({ code, body })
    });

    updateConfig({ tools: { enabled: false } });
    const blocked = await call();
    assert.equal(blocked.code, 403, `工具总开关关闭时应 403，实际 ${blocked.code}`);
    assert.equal(executed, 0, '被禁用的工具绝不能执行');

    updateConfig({ tools: { enabled: true } });
    const allowed = await call();
    assert.equal(allowed.code, 200, '开启后应正常执行');
    assert.equal(executed, 1, '开启后应执行一次');
  } finally {
    unregisterTool('sticker__note');
    updateConfig({ tools: { enabled: true } });
  }
});

// ── DB-3 ────────────────────────────────────────────────────────────────
test('DB-3：stop 确认进程已死后立即清 child，不再假报运行中 3 秒', async () => {
  const { createProtocolLauncher } = await import('../src/protocol-launcher.js');
  const dir = path.join(TMP, 'snowluma-fake');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.mjs'), '// fake');
  fs.writeFileSync(path.join(dir, 'node.exe'), 'fake');

  const FAKE_PID = 2_147_483_647; // 不存在的 pid → process.kill(pid,0) 抛 ESRCH → alive=false
  const fakeChild = new EventEmitter();
  fakeChild.pid = FAKE_PID;
  fakeChild.stdout = { setEncoding() {}, on() {} };
  fakeChild.stderr = { setEncoding() {}, on() {} };
  const fakeSpawn = (cmd) => {
    const killer = new EventEmitter();
    if (String(cmd).toLowerCase().includes('taskkill')) {
      setImmediate(() => killer.emit('exit', 0));
    }
    return cmd === 'taskkill' ? killer : fakeChild;
  };
  const emitted = [];
  const launcher = createProtocolLauncher({
    getConfig: () => ({ protocol: { launcher: { dir } } }),
    updateConfig: (x) => x,
    emit: (type, payload) => emitted.push({ type, payload }),
    log: () => {},
    spawnImpl: fakeSpawn,
    isElectron: false
  });

  const launched = await launcher.launch(dir);
  assert.equal(launched.ok, true, `启动应成功：${launched.error || ''}`);
  assert.equal(launcher.status().running, true, '启动后应报运行中');

  const stopped = await launcher.stop();
  assert.equal(stopped.ok, true, `停止应成功：${stopped.error || ''}`);
  const st = launcher.status();
  assert.equal(st.running, false, 'stop 返回后必须立刻不再是 running（不再等 3 秒）');
  assert.equal(st.pid, null, '死 pid 必须立刻清掉，避免 launch 误判 alreadyRunning');
  assert.equal(st.stopping, false, 'stopping 必须立刻复位');
  assert.ok(emitted.some((e) => e.type === 'protocol-status'), '必须发一次 protocol-status 通知 UI');

  // 立刻再 launch 不应被误判为 alreadyRunning
  const relaunched = await launcher.launch(dir);
  assert.equal(relaunched.alreadyRunning, undefined, '停止后立刻重启不能被误判为已在运行');
});

// ── DB-5 ────────────────────────────────────────────────────────────────
test('DB-5：目录导入不再误拒 `..config.js` 这类合法文件名', async () => {
  const { importPath } = await import('../src/module-import.js');
  const src = path.join(TMP, 'src-module');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'skill.json'), '{"name":"fix3-probe"}');
  fs.writeFileSync(path.join(src, '..config.js'), 'module.exports = {};');
  const r = importPath(src, { kind: 'skill' });
  assert.ok(r && r.id, '以 `..` 开头的普通文件名不应被当成路径穿越');
  assert.ok(fs.existsSync(path.join(r.dir, '..config.js')), '文件应被正常写入目标目录');
  // 登记导入产物，收尾时清掉（技能目录不跟随 QQ_AGENT_DATA_DIR）
  if (r?.dir) importedSkillDirs.push(r.dir);
});
