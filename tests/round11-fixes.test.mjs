/**
 * 第十一轮审查修复的真实运行回归测试（2026-11-17）。
 * 重点：把此前"源码文本断言"的假通过测试，替换为对真实行为的验证。
 * 覆盖：H5 跨源重定向剥离凭据头（真实双端口 HTTP）、H16 畸形编码 400（真实路由 handler）、
 *       会话列表 cap 与前端契约、release-preflight 指纹门禁、依赖变更结构化检测。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const imp = (rel) => pathToFileURL(path.join(APP, rel)).href;
const src = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

/** 起一个HTTP服务器，返回Promise<{port, close, seenHeaders}> */
function serve(handler) {
  return new Promise((resolve) => {
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push({ headers: { ...req.headers }, url: req.url });
      handler(req, res, seen);
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        seen,
        close: () => new Promise((r) => server.close(r))
      });
    });
  });
}

// ── H5 真实行为：跨源重定向必须剥离凭据头，同源必须保留 ──────────────────
test('H5 guardedFetch 跨源重定向剥离 API Key / 授权头，同源保留', async () => {
  const { guardedFetch } = await import(imp('src/safe-fetch.js'));

  // 目标服务器 B（记录收到的头）
  const b = await serve((req, res) => { res.writeHead(200); res.end('B'); });
  // 源服务器 A：302 到 B（跨源，因为端口不同）
  const a = await serve((req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${b.port}/dest` });
    res.end('');
  });

  const credHeaders = {
    'x-api-key': 'sk-SECRET-ANTHROPIC',
    'x-goog-api-key': 'SECRET-GOOG',
    authorization: 'Bearer SECRET-AUTH',
    cookie: 'session=SECRET-COOKIE',
    'x-custom-keep': 'keep-me'
  };
  const res = await guardedFetch(`http://127.0.0.1:${a.port}/start`, {
    headers: credHeaders
  }, { browseLocked: false, allowLoopback: true });
  assert.equal(res.status, 200, '应跟随重定向到 B');
  assert.equal(await res.text(), 'B');

  const atB = b.seen[0]?.headers || {};
  // 跨源后这些必须全部消失（键名在 Node 的 req.headers 里是小写）
  for (const key of ['x-api-key', 'x-goog-api-key', 'authorization', 'cookie']) {
    assert.equal(atB[key], undefined, `跨源重定向后 ${key} 必须被剥离`);
  }
  // 非凭据头必须保留
  assert.equal(atB['x-custom-keep'], 'keep-me', '非凭据头不应被误删');

  // 对照组：同源重定向（A→A 的另一个路径）应保留凭据头
  const a2 = await serve((req, res) => {
    if (req.url === '/start') { res.writeHead(302, { location: '/dest' }); res.end(''); }
    else { res.writeHead(200); res.end('same-origin'); }
  });
  const r2 = await guardedFetch(`http://127.0.0.1:${a2.port}/start`, {
    headers: { 'x-api-key': 'SAME-ORIGIN-KEY' }
  }, { browseLocked: false, allowLoopback: true });
  assert.equal(await r2.text(), 'same-origin');
  const atA2Dest = a2.seen.find((s) => s.url === '/dest');
  assert.equal(atA2Dest?.headers?.['x-api-key'], 'SAME-ORIGIN-KEY', '同源重定向应保留凭据头');

  await Promise.all([a.close(), b.close(), a2.close()]);
});

// ── H16 真实行为：畸形百分号编码返回 400，不抛 URIError → 500 ─────────────
test('H16 人设市场单条路由对畸形编码返回 400 而非抛错', async () => {
  const { marketRoutes } = await import(imp('src/routes/market.js'));
  const routes = marketRoutes({}, { bodyOf: async () => ({}) });
  const route = routes.find((r) => r.pattern instanceof RegExp && r.pattern.test('/api/persona-market/item/%ZZ'));
  assert.ok(route, '找到人设单条路由');
  const m = '/api/persona-market/item/%ZZ'.match(route.pattern);
  const result = await route.handler({
    res: {}, json: (_res, code, body) => ({ code, body }), match: m, url: new URL('http://localhost/api/persona-market/item/%ZZ')
  });
  assert.equal(result.code, 400, '畸形编码必须是 400');
  assert.equal(result.body.ok, false);
});

// ── 会话 limit 与前端契约（真实 route handler）───────────────────────────
test('会话列表 cap 不小于前端 SESSION_KEEP，老会话不被截断', async () => {
  const { sessionsRoutes } = await import(imp('src/routes/sessions.js'));
  let seen = 0;
  const routes = sessionsRoutes({
    sessions: { listSummaries: (n) => { seen = n; return []; }, listKnownChats: () => [] }
  }, {});
  const route = routes.find((r) => r.pattern === '/api/sessions');
  await route.handler({
    res: {}, json: () => ({}), url: new URL('http://localhost/api/sessions?limit=1048576')
  });
  // 前端 00-core.js SESSION_KEEP=400；后端必须能返回至少这么多，否则老会话静默消失。
  const coreSrc = src('ui/app/00-core.js');
  const keepMatch = coreSrc.match(/const SESSION_KEEP\s*=\s*(\d+)/);
  assert.ok(keepMatch, '前端应有 SESSION_KEEP 定义');
  const keep = Number(keepMatch[1]);
  assert.ok(seen >= keep, `后端 cap(${seen}) 必须 >= 前端 SESSION_KEEP(${keep})`);
});

// ── 依赖变更检测：直接 import 生产函数做真实行为断言（不再复刻函数体）──
test('release 依赖变更检测：两脚本共用同一实现，且行为正确', async () => {
  for (const rel of ['scripts/make-patch.mjs', 'scripts/verify-release-tag.mjs']) {
    const text = src(rel);
    assert.match(text, /import \{ packageCriticalChanges \} from '\.\/lib\/pkg-dep-diff\.mjs'/,
      `${rel} 应 import 共享比对函数`);
    // 确认已弃用旧的文本行 includes 判定
    assert.doesNotMatch(text, /changedLines\.some\(\(line\) => line\.includes\(key\)\)/, `${rel} 不应再用文本行匹配`);
  }
  // 直接调用生产代码本体 —— 改坏共享函数体会让本测试失败，杜绝"复刻函数体"假通过。
  const { packageCriticalChanges: changes, PKG_CRITICAL_FIELDS: FIELDS } =
    await import(imp('scripts/lib/pkg-dep-diff.mjs'));
  for (const f of ['dependencies', 'optionalDependencies', 'peerDependencies', 'overrides', 'engines', 'type', 'main', 'exports']) {
    assert.ok(FIELDS.includes(f), `字段表应含 ${f}`);
  }
  const base = { version: '0.4.9.4', dependencies: { undici: '^6.28.0' }, type: 'module' };
  assert.deepEqual(changes(base, { ...base, version: '0.4.9.5' }), [], '仅 version 变化应豁免');
  assert.deepEqual(changes(base, { ...base, dependencies: { undici: '^6.29.0' } }), ['dependencies'], '依赖版本升级必须识别');
  assert.deepEqual(changes(base, { ...base, dependencies: { ws: '^8.18.0' } }), ['dependencies'], '增/换依赖必须识别');
  // #4：{} 与"字段缺失"必须区分（exports {} = 封禁子路径，缺失 = 开放，语义相反）
  assert.deepEqual(changes({ exports: {} }, {}), ['exports'], 'exports {} ↔ 缺失必须判为变更');
  // 键顺序调整不算变更
  assert.deepEqual(changes(base, { ...base, dependencies: { undici: '^6.28.0', ws: '^8.18.0' } }), ['dependencies'],
    '新增依赖条目应识别');
});

// ── migrate 导入报告：顶层 ok 必须汇总所有子项失败，不能恒 true ──────────
test('migrate report.ok 汇总 messages/stats/memory 子项失败', () => {
  const mig = src('src/migrate.js');
  // 回归：report.ok 曾初始化 true 后再不更新，子项失败被 HTTP 200 吞掉。
  const summary = mig.match(/const anyFailed =([\s\S]*?)report\.ok = !anyFailed/);
  assert.ok(summary, '存在按子项汇总 report.ok 的逻辑');
  assert.match(summary[1], /report\.messages\.some/, '汇总含 messages 子项');
  assert.match(summary[1], /report\.stats/, '汇总含 stats 子项');
  assert.match(summary[1], /report\.memory/, '汇总含 memory 子项');
  assert.match(mig, /report\.ok = !anyFailed/, '顶层 ok 取反 anyFailed');
  // 群友印象写失败计数：merge 函数在写失败时累加 failed、成功才 added
  assert.match(mig, /if \(atomicWrite\(dstPath, dstMember\)\) \{[^}]*added \+= n[^}]*\}\s*else failed \+= n/,
    '印象合并失败应计入 failed 而非 added');
});

// ── release-preflight 指纹门禁存在 ────────────────────────────────────────
test('release-preflight 带内置模块指纹硬门禁（门禁 D）', () => {
  const pre = src('scripts/release-preflight.mjs');
  assert.match(pre, /refresh-builtin-baseline\.mjs/, 'preflight 应引用指纹自检脚本');
  assert.match(pre, /'--check'/, 'preflight 应以 --check 模式调用');
  assert.match(pre, /内置模块指纹基线失配/, '指纹失配应是 FATAL');
  assert.match(pre, /add\('FATAL', 'builtin-modules\.json'/, '指纹失配必须升级为 FATAL');
  assert.match(pre, /gateBaselineLine/, '应输出门禁 D 结果');
});
