/**
 * 第十二轮审查修复的真实运行回归测试（2026-11-17）。
 * 覆盖：
 *   R12-1 /api/protocol/detect handler 必须拿到注入的 isPortOpen，不再 ReferenceError
 *   R12-2 atomicWriteJson 序列化失败（循环引用 / BigInt）返回 false 不抛
 *   R12-3 tool-guard 对 {isError:true} 的返回也计入连续失败并熔断
 *   R12-4 headless server.js 同时注册 SIGINT / SIGTERM（源码契约）
 *   R12-5 validatePatchManifest 拒绝反斜杠 / 盘符 / NUL 的 path（防御纵深对齐）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const imp = (rel) => pathToFileURL(path.join(APP, rel)).href;
const src = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

// 顶层 import，避免测试间的顺序依赖
const { validatePatchManifest } = await import(imp('src/self-update.js'));

// ── R12-1 protocol/detect handler 不再 ReferenceError ────────────────────
test('R12-1 /api/protocol/detect 用注入的 isPortOpen 调用 detectProtocol，不再 500', async () => {
  const { protocolRoutes } = await import(imp('src/routes/protocol.js'));
  let gotArg = null;
  const sentinel = async () => false;
  const routes = protocolRoutes({
    detectProtocol: async (arg) => { gotArg = arg; return { found: false }; },
    isPortOpen: sentinel
  }, { bodyOf: () => ({}) });
  const route = routes.find((r) => r.pattern === '/api/protocol/detect');
  assert.ok(route, '路由应存在');
  const json = (res, code, body) => ({ code, body });
  const out = await route.handler({ res: {}, json });
  assert.equal(out.code, 200);
  assert.ok(gotArg, 'detectProtocol 应被调用');
  assert.equal(gotArg.isPortOpen, sentinel, '必须把注入的 isPortOpen 透传进去');
});

// ── R12-2 atomicWriteJson 序列化失败返回 false 不抛 ───────────────────────
test('R12-2 atomicWriteJson 循环引用返回 false 且不抛', async () => {
  const { atomicWriteJson } = await import(imp('src/atomic-write.js'));
  const cyc = {}; cyc.self = cyc;
  const origErr = console.error;
  const logs = [];
  console.error = (...a) => logs.push(a.join(' '));
  try {
    const ret = atomicWriteJson(path.join(os.tmpdir(), '_r12_cyc.json'), cyc);
    assert.equal(ret, false, '序列化失败应返回 false');
    assert.ok(logs.some((l) => l.includes('JSON 序列化失败')), '应记录序列化失败日志');
  } finally {
    console.error = origErr;
  }
});

test('R12-2 atomicWriteJson BigInt 返回 false 且不抛', async () => {
  const { atomicWriteJson } = await import(imp('src/atomic-write.js'));
  const origErr = console.error;
  console.error = () => {};
  try {
    const ret = atomicWriteJson(path.join(os.tmpdir(), '_r12_big.json'), { n: 1n });
    assert.equal(ret, false);
  } finally {
    console.error = origErr;
  }
});

// ── R12-3 tool-guard 对 isError 返回也熔断 ────────────────────────────────
test('R12-3 扩展工具连续返回 isError 也应触发熔断', async () => {
  const tg = await import(imp('src/tool-guard.js'));
  tg.resetBreakers();
  const origErr = console.error;
  console.error = () => {};
  try {
    const guarded = tg.guardToolExecute(
      async () => ({ content: '工具内部报错', isError: true }),
      'r12-skill', 'r12-tool'
    );
    for (let i = 0; i < 6; i++) await guarded({}, {});
    const st = tg.breakerStateOf('r12-skill');
    assert.equal(st.open, true, '连续失败达阈值应熔断');
    assert.ok(st.fails >= tg.TOOL_GUARD.failThreshold, 'fails 应累计到阈值');
    // 熔断后再次调用应直接拿到系统护栏返回，execute 不再被调用
    let called = 0;
    const g2 = tg.guardToolExecute(async () => { called++; return { content: 'ok' }; }, 'r12-skill-2', 't');
    // 先把它打到熔断
    for (let i = 0; i < 6; i++) {
      await tg.guardToolExecute(async () => ({ isError: true }), 'r12-skill-2', 't')({}, {});
    }
    const blocked = await g2({}, {});
    assert.equal(blocked.isError, true, '熔断期间应返回系统说明');
    assert.equal(called, 0, '熔断期间原 execute 不应被调用');
  } finally {
    tg.resetBreakers();
    console.error = origErr;
  }
});

// ── R12-4 server.js 双信号优雅关闭（源码契约） ────────────────────────────
test('R12-4 headless server.js 同时注册 SIGINT 与 SIGTERM', () => {
  const s = src('src/server.js');
  assert.match(s, /process\.on\(\s*['"]SIGINT['"]/, '应注册 SIGINT');
  assert.match(s, /process\.on\(\s*['"]SIGTERM['"]/, '应注册 SIGTERM');
  assert.match(s, /await\s+app\.stop\(\)/, '优雅关闭应调用 app.stop()');
  assert.match(s, /if\s*\(\s*stopping\s*\)\s*return/, '关闭应幂等，避免双信号重复 stop');
});

// ── R12-5 manifest safeRel 拒绝反斜杠 / 盘符 / NUL ────────────────────────
test('R12-5 validatePatchManifest 拒绝反斜杠逃逸路径', () => {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'r12-manifest-'));
  const base = '0.0.0';
  const writeManifest = (files) => {
    fs.writeFileSync(path.join(staging, 'manifest.json'), JSON.stringify({
      type: 'patch', base, files
    }));
  };
  try {
    const expectThrow = (p) => {
      writeManifest([{ path: p, sha256: 'a'.repeat(64) }]);
      assert.throws(() => validatePatchManifest(staging, base), (e) => {
        // 反斜杠 / 盘符 / NUL 都应该被拒；只要不是"校验通过"即可
        return /反斜杠|盘符|非法|可疑|逃逸|相对/.test(e?.message || '');
      }, `应拒绝路径：${JSON.stringify(p)}`);
    };
    expectThrow('..\\..\\evil.js');
    expectThrow('data\\config.json');
    expectThrow('C:evil.js');
    expectThrow('src\x00evil.js');
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
});
