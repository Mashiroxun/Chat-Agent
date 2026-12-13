// 2026-11-26 第三轮独立审查（跨模块数据流 / 失败路径对抗）回归测试。
//
// 覆盖 6 条已确认修复：
//   ① [P2] 令牌轮换落盘失败仍报成功 → 重启后旧令牌复活
//   ② [P2] 升级备份目录被 plugin-loader 当正式模块加载，旧版本抢注
//   ③ [P2] 参数被拒的降级重试是一次真实计费请求，却没扣请求预算
//   ④ [P2] zip 部分写盘失败报「导入成功」，留下残缺草稿
//   ⑤ [P3] 自身动作留档用「你」，与 appendSelf 的「我」人称冲突
//   ⑥ [P2] 双清单包的预检清单按 zip 顺序取，与实际模块根口径不一致
//
// 除源码契约外，①③④ 走真实函数/真实 HTTP 服务，② 走真实模块加载，
// 每条都可用「临时回退修复 → 测试必挂」验证区分度。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const imp = (rel) => pathToFileURL(path.join(APP, rel)).href;
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-final4-'));
// 2026-12-05：进程内 import 业务模块（plugin-loader.js / llm.js / prompt.js…）前先隔离
// 数据目录，否则夹具日志（HTTP 401 / 超预算 / 工具 id 冲突）会写进源码树默认的 data/logs/。
// 落在 tmpRoot 里，由下面的 after 一并清理。`npm test` 跑时 tests/_setup.mjs 已统一设好。
if (!process.env.QQ_AGENT_DATA_DIR) {
  process.env.QQ_AGENT_DATA_DIR = fs.mkdtempSync(path.join(tmpRoot, 'data-'));
}
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });

// ─────────────────────────────────────────────────────────────────────────────
// ① 令牌轮换：落盘失败必须如实回报
// ─────────────────────────────────────────────────────────────────────────────

test('令牌轮换：配置只改内存时，getLastConfigPersist 能检出失败（真实执行）', () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'token-'));
  // 把 config.json 占成目录 → 启动时 readFileSync 抛 EISDIR → configWriteBlock 生效，
  // updateConfig 只改内存、不落盘（正是现实里磁盘/权限故障的等价场景）。
  fs.mkdirSync(path.join(dir, 'config.json'));
  const body = `
    import { rotateConsoleToken, getConsoleToken, getLastConfigPersist, getConfigWriteBlock }
      from ${JSON.stringify(imp('src/config.js'))};
    const t = rotateConsoleToken();
    console.log(JSON.stringify({ t, persist: getLastConfigPersist(), blocked: !!getConfigWriteBlock(), active: getConsoleToken() }));
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', body], {
    cwd: APP, env: { ...process.env, QQ_AGENT_DATA_DIR: dir }, encoding: 'utf8', timeout: 30000
  });
  assert.equal(r.status, 0, `子进程失败：${r.stderr}`);
  const out = JSON.parse(r.stdout.trim());
  assert.equal(out.blocked, true, '必须命中配置写保护分支');
  assert.equal(out.persist?.ok, false, '轮换必须能被识别出「只改内存、没落盘」');
  assert.equal(out.t, out.active, '但本进程内新令牌必须立即生效');
});

test('令牌轮换路由：回报 saved 与 warning，不再无条件 200 {token}', () => {
  const src = read('src/app.js');
  const at = src.indexOf("pathname === '/api/console-token/regenerate'");
  assert.ok(at > 0, '必须存在轮换路由');
  const seg = src.slice(at, at + 1600);
  assert.match(seg, /getLastConfigPersist\(\)/, '必须读取落盘结果');
  assert.match(seg, /getConfigWriteBlock\(\)/, '必须读取启动写保护状态');
  // 不能只断言 `/saved:/` —— `saved: true` 也匹配，回退验证时会假绿。
  assert.match(seg, /saved:\s*!blocked\s*&&\s*!saveFailed/, 'saved 必须由真实落盘状态算出');
  assert.match(seg, /warning:/, '必须给出可操作的提示');
  assert.match(seg, /重启后会退回旧令牌/, '提示必须说清「旧令牌复活」这个真实后果');
});

// ─────────────────────────────────────────────────────────────────────────────
// ② 升级备份目录：不得被当正式模块抢注 id
// ─────────────────────────────────────────────────────────────────────────────

test('插件加载：隐藏备份目录不参与加载，新版本不被旧版本抢注（真实执行）', async () => {
  const { loadPlugins } = await import(imp('src/plugin-loader.js'));
  const root = fs.mkdtempSync(path.join(tmpRoot, 'backup-'));
  const plugins = path.join(root, 'plugins');
  fs.mkdirSync(plugins);
  for (const [dir, ver] of [['.demo.backup-1-abc', '1.0.0-OLD'], ['demo', '2.0.0-NEW']]) {
    const d = path.join(plugins, dir);
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, 'plugin.json'), JSON.stringify({
      id: 'qa-demo-backup', name: dir, version: ver, apiVersion: 1,
      kind: 'plugin', capabilities: [], permissions: [], entry: 'index.js'
    }));
    fs.writeFileSync(path.join(d, 'index.js'), 'export const hooks = {};\n');
  }
  const logs = [];
  const out = await loadPlugins({
    log: (s) => logs.push(String(s)),
    roots: { plugins, skills: path.join(root, 'empty-skills') }
  });
  assert.equal(out.failed.length, 0, `不应有 id 冲突：${JSON.stringify(out.failed)}`);
  assert.equal(out.loaded.length, 1, '只应加载正式目录一份');
  assert.equal(logs.filter((s) => s.includes('OLD')).length, 0, '旧版本备份不得被加载');
  assert.equal(logs.filter((s) => s.includes('NEW')).length, 1, '加载的必须是新版本');
});

test('zip-install：备份清理失败必须留可见日志，不再静默吞掉', () => {
  const src = read('src/zip-install.js');
  assert.match(src, /catch \(cleanupError\)/, '备份清理失败必须被显式捕获并提示');
  assert.match(src, /旧版本备份目录清理失败/, '必须告诉用户留下了旧代码备份');
  assert.match(src, /不会被自动加载/, '必须说明加载侧已堵住');
});

// ─────────────────────────────────────────────────────────────────────────────
// ③ 降级重试：额外的一发必须同样扣预算
// ─────────────────────────────────────────────────────────────────────────────

test('降级重试：两次真实请求对应两次记账（真实 HTTP 服务）', async () => {
  const { skillManager } = await import(imp('src/skills/manager.js'));
  skillManager.register({
    manifest: {
      id: 'qa-retry-advisor', name: 'test', version: '1.0.0', apiVersion: 1,
      kind: 'plugin', capabilities: ['llm.retry-advisor'], enabledByDefault: true
    },
    providers: {
      'llm.retry-advisor': ({ body, status }) => status === 400
        ? { body: { ...body, temperature: undefined }, reason: '去掉 temperature' }
        : null
    },
    loadError: null,
    source: 'plugin',
    // 模拟 builtin/trusted：只有 fullHostAccess 的模块才能提供 llm.* 扩展点
    fullHostAccess: true
  });

  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      if (hits === 1) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unsupported parameter: temperature' } }));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'x',
          choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
        }));
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const port = server.address().port;
    const { chatCompletionWithRetry } = await import(imp('src/llm.js'));
    let attempts = 0;
    const r = await chatCompletionWithRetry(
      {
        messages: [{ role: 'user', content: 'hi' }], temperature: 0.7, tag: 'qa-final4',
        overrides: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm' }
      },
      0,
      { onAttempt: () => { attempts += 1; } }
    );
    assert.equal(hits, 2, '确实发生了两次真实计费请求（首发 + 降级重发）');
    assert.equal(attempts, 2, `预算回调必须记两次，实际 ${attempts} —— 修前会是 1`);
    assert.equal(r?.message?.content, 'ok', '降级重试应正常拿到结果');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ④ zip 部分写盘失败：fail-closed + 回滚
// ─────────────────────────────────────────────────────────────────────────────

test('zip 解压：写盘失败报失败并回滚已写入文件（真实执行）', async () => {
  const m = await import(imp('src/harness/forge/forge-tools.js'));
  const dataRoot = fs.mkdtempSync(path.join(tmpRoot, 'zipfail-'));
  const ctx = { appRoot: APP, dataRoot };
  const id = 'qa-zip-fail';
  const dir = m.draftDir(ctx, id);
  // 把冲突路径本身占成目录 → writeFileSync 抛 EISDIR
  fs.mkdirSync(path.join(dir, 'trap', 'entry.js'), { recursive: true });
  const entries = [
    { name: 'plugin.json', data: Buffer.from(JSON.stringify({ id: 'x', name: 'x' })) },
    { name: 'trap/entry.js', data: Buffer.from('export const x = 1;') }
  ];
  const r = m.extractZipToDraft(ctx, id, Buffer.from('fake'), () => entries);
  assert.equal(r.ok, false, '部分写盘失败必须报失败，不能报「导入成功」');
  assert.match(String(r.error), /写盘失败/, '错误原因必须说清是写盘失败');
  assert.equal(fs.existsSync(path.join(dir, 'plugin.json')), false, '已写入的半截文件必须回滚');
});

test('zip 解压：forge 把 600 条目 / 128MB 上限传给 parseZip，而不是默认 100 / 32MB', async () => {
  const m = await import(imp('src/harness/forge/forge-tools.js'));
  const dataRoot = fs.mkdtempSync(path.join(tmpRoot, 'ziplimits-'));
  let seen = null;
  const r = m.extractZipToDraft(
    { appRoot: APP, dataRoot },
    'qa-zip-limits',
    Buffer.from('fake'),
    (_buf, opts) => { seen = opts; return []; }
  );
  assert.ok(seen, 'parseZip 应被调用');
  assert.equal(seen.maxFiles, m.ZIP_MAX_ENTRIES, '条目数上限必须与 ZIP_MAX_ENTRIES 一致');
  assert.equal(seen.maxTotal, m.ZIP_LIMITS.maxTotalBytes, '总体积上限必须与 ZIP_LIMITS 一致');
  assert.equal(r.ok, false, '空条目仍应报错，但限制参数已经传下去了');
});

// ─────────────────────────────────────────────────────────────────────────────
// ⑤ 自身动作留档人称
// ─────────────────────────────────────────────────────────────────────────────

test('sender：自身动作留档统一用「我」，不再与 appendSelf 人称冲突', () => {
  const src = read('src/sender.js');
  assert.match(src, /\[表情回应\] 我给 #/, '表情回应用第一人称');
  assert.match(src, /\[撤回\] 我撤回了 #/, '撤回复用第一人称');
  // 只检查真正写进 appendSelf 的文本，不扫注释 —— 修复说明里本来就引用了旧文案。
  const written = [...src.matchAll(/appendSelf\(chatKey,\s*\{\s*text:\s*`?([^`}',]+)/g)].map((m) => m[1]);
  assert.equal(written.some((s) => /你给|你撤回/.test(s)), false, `不得残留第二人称：${JSON.stringify(written)}`);
});

// ─────────────────────────────────────────────────────────────────────────────
// ⑥ 双清单包：预检与实际模块根同优先级
// ─────────────────────────────────────────────────────────────────────────────

test('zip-install：清单定位按 manifestNames 优先级，不按 zip 条目顺序', () => {
  const src = read('src/zip-install.js');
  const at = src.indexOf('let hit = null;');
  assert.ok(at > 0, '必须存在按优先级选清单的逻辑');
  const seg = src.slice(at, at + 500);
  assert.match(seg, /for \(const want of manifestNames\)/, '外层循环必须是清单名优先级');
  assert.match(seg, /if \(hit\) break;/, '找到即停');
  assert.equal(/const hit = entries\.find/.test(seg), false, '不得再按 zip 条目顺序挑第一份清单');
});
