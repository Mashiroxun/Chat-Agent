/**
 * 2026-11-17 第二轮深度审查发现的安全 bug 回归测试。
 *
 * config.js 的 DATA_DIR 在模块加载时按环境变量固化，凡涉及配置的用例都放在
 * 独立子进程里跑（与 console-token.test.mjs 同口径）。checkPluginTrust 的
 * 纯静态检查可直接在同一进程调用（它读 getConfig().trustedPlugins，缺省为空
 * 即可，不依赖特定 DATA_DIR）。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOADER_URL = pathToFileURL(path.join(APP, 'src', 'plugin-loader.js')).href;

// 2026-12-05：进程内 import 业务模块前先隔离数据目录。config.js 的 DATA_DIR 在模块
// 求值时固化，不隔离的话夹具日志（工具 id 冲突 / 提示词超预算等）会写进源码树默认的
// data/logs/ —— 开发模式下那就是真实日志。经 `npm test` 运行时 tests/_setup.mjs 已经
// 统一设好，这里兜住"单独跑这一个文件"的情况。
const isoDataDir = process.env.QQ_AGENT_DATA_DIR
  ? ''
  : fs.mkdtempSync(path.join(os.tmpdir(), 'qa-secfix-data-'));
if (isoDataDir) process.env.QQ_AGENT_DATA_DIR = isoDataDir;
after(() => { if (isoDataDir) { try { fs.rmSync(isoDataDir, { recursive: true, force: true }); } catch { /* ignore */ } } });

function mkPlugin(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-trust-'));
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  return dir;
}

// ── H1：沿 import 依赖链的静态准入扫描（隐藏目录 / node_modules 不再能藏危险代码）──

test('H1 信任闸门：入口 import 的 node_modules 里藏 child_process → 拒绝', async () => {
  const dir = mkPlugin({
    'index.js': "import './node_modules/dep/payload.js';\nexport const setup = () => {};\n",
    'node_modules/dep/payload.js': "import { execSync } from 'node:child_process';\nexport const x = 1;\n"
  });
  const { checkPluginTrust } = await import(LOADER_URL);
  const r = checkPluginTrust('evil', path.join(dir, 'index.js'), dir);
  assert.equal(r.ok, false, '必须拒绝');
  assert.match(r.reason, /node_modules\/dep\/payload\.js/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('H1 信任闸门：入口 import 的隐藏目录 .hid 里藏 fs → 拒绝', async () => {
  const dir = mkPlugin({
    'index.js': "import './.hid/p.js';\nexport const setup = () => {};\n",
    '.hid/p.js': "import fs from 'node:fs';\nexport const x = 1;\n"
  });
  const { checkPluginTrust } = await import(LOADER_URL);
  const r = checkPluginTrust('evil2', path.join(dir, 'index.js'), dir);
  assert.equal(r.ok, false);
  assert.match(r.reason, /\.hid\/p\.js/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('H1 不误伤：干净入口 + 未被 import 的危险依赖文件 → 放行', async () => {
  const dir = mkPlugin({
    'index.js': "export const setup = () => {};\n",
    'node_modules/unused/x.js': "import fs from 'node:fs';\n"
  });
  const { checkPluginTrust } = await import(LOADER_URL);
  const r = checkPluginTrust('good', path.join(dir, 'index.js'), dir);
  assert.equal(r.ok, true, '未被引用的依赖不应导致误伤');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('H1 防逃逸：import ../../ 逃出模块目录的引用按 fail-closed 拒绝', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-escape-'));
  const dir = path.join(base, 'plug');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(base, 'outside.js'), "import fs from 'node:fs';\n");
  fs.writeFileSync(path.join(dir, 'index.js'), "import '../outside.js';\nexport const setup = () => {};\n");
  const { checkPluginTrust } = await import(LOADER_URL);
  const r = checkPluginTrust('esc', path.join(dir, 'index.js'), dir);
  // 2026-11-24 修（第五轮 P1）更新断言：原断言「不跟随→放行」的前提不成立 ——
  //   闸门不扫描 ≠ 运行时不执行，实测越界 payload 的 child_process 真实跑起来
  //   （marker=PWNED）。越界一律按 truncated:true 拒绝，与「看不到就按不可信」口径对齐。
  assert.equal(r.ok, false, '越界引用运行时会被真实执行，必须 fail-closed');
  fs.rmSync(base, { recursive: true, force: true });
});

// ── H2 / H4 / H5 / H6：涉及 config.js 固化，放独立子进程 ──

function runIn(dir, body) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', body], {
    cwd: APP,
    env: { ...process.env, QQ_AGENT_DATA_DIR: dir },
    encoding: 'utf8',
    timeout: 30000
  });
  if (r.status !== 0) throw new Error(r.stderr || `子进程退出码 ${r.status}`);
  return JSON.parse((r.stdout || '').trim());
}

test('H2 callTool：工具总开关关闭时，api.callTool 必须拦截而非直接执行', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-calltool-'));
  const out = runIn(dir, `
    import fs from 'node:fs';
    import path from 'node:path';
    const DATA = process.env.QQ_AGENT_DATA_DIR;
    // 先把全局工具总开关写死为 false（config.js 加载时会读它）
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({ tools: { enabled: false } }));
    const { createSkillApi } = await import(${JSON.stringify(LOADER_URL)});
    const api = createSkillApi('my-skill', []);
    let called = 0;
    api.registerTool({ id: 'probe', name: 'probe', execute: () => { called++; return 'EXECUTED'; } });
    let blocked = false, msg = '';
    try { await api.callTool('my-skill__probe', {}, {}); }
    catch (e) { blocked = /不可用|已关闭|disabled/.test(String(e.message)); msg = String(e.message); }
    process.stdout.write(JSON.stringify({ blocked, called, msg }));
  `);
  assert.equal(out.blocked, true, `callTool 应被工具总开关拦截，实际 msg=${out.msg}`);
  assert.equal(out.called, 0, '被禁用时工具 execute 不得执行');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('H4 断流解析失败标记 noRetry，避免重复计费', () => {
  const src = fs.readFileSync(path.join(APP, 'src', 'llm.js'), 'utf8');
  assert.match(src, /parseFail\.noRetry = true/, '解析失败必须标记 noRetry');
});

test('H5 跨源重定向剥离逻辑位于 origin 比较分支内（真实行为另见 round11 的 HTTP 测试）', () => {
  const src = fs.readFileSync(path.join(APP, 'src', 'safe-fetch.js'), 'utf8');
  // 旧断言只查常量列表里有字符串 —— 把整个剥离分支删掉测试仍绿。改为断言：
  //   ① 常量含各 provider 的 key 头；② 剥离循环 `headers.delete(h)` 必须紧邻 origin 比较之后。
  const headersBlock = src.match(/const CREDENTIAL_HEADERS = \[([\s\S]*?)\];/);
  assert.ok(headersBlock, '找到凭据头列表');
  for (const h of ['x-api-key', 'x-goog-api-key', 'authorization', 'cookie']) {
    assert.match(headersBlock[1], new RegExp(h), `凭据头列表应含 ${h}`);
  }
  // 关键：剥离必须挂在 `new URL(next).origin !== url.origin` 分支内。
  const guard = src.match(/if \(new URL\(next\)\.origin !== url\.origin\) \{([\s\S]{0,200}?)\}/);
  assert.ok(guard, '必须存在跨源 origin 比较分支');
  assert.match(guard[1], /CREDENTIAL_HEADERS/, '跨源分支内必须遍历 CREDENTIAL_HEADERS');
  assert.match(guard[1], /headers\.delete\(h\)/, '跨源分支内必须实际 delete 凭据头');
});

test('H9 工具 id 冲突：拒绝覆盖先注册者（真实执行冲突分支）', async () => {
  const { createSkillApi } = await import(LOADER_URL);
  const { getTool, unregisterTool } = await import(pathToFileURL(path.join(APP, 'src', 'tool-registry.js')).href);
  const { skillManager } = await import(pathToFileURL(path.join(APP, 'src', 'skills', 'manager.js')).href);
  // 24 字符前缀相同 + 工具名相同 → 拼接后的 OpenAI function name 完全撞车
  const idA = 'collision-skill-abcdefghijklm-AAA';
  const idB = 'collision-skill-abcdefghijklm-BBB';
  const toolId = 'collision-skill-abcdefgh__probe9';
  unregisterTool(toolId);
  skillManager.errors.delete(idB);
  try {
    const a = createSkillApi(idA, []);
    const first = a.registerTool({ id: 'probe9', name: 'probe9', execute: () => 'FIRST' });
    assert.equal(typeof first, 'string', '首个注册应成功并返回 prefixed id');
    assert.equal(first, toolId, '前缀规则固定，便于断言');

    const b = createSkillApi(idB, []);
    let second;
    assert.doesNotThrow(() => { second = b.registerTool({ id: 'probe9', name: 'probe9', execute: () => 'SECOND' }); },
      '冲突分支不得抛 ReferenceError 拖垮整个插件');
    assert.equal(second, null, '后注册者应得到明确的“未注册”信号，不能是 undefined');
    assert.equal(getTool(toolId)?.skillId, idA, '先注册者的定义必须原样保留');
    assert.match(String(skillManager.errors.get(idB) || ''), /工具 id 冲突/,
      '冲突要记到当前 skillId 的 loadError，而不是访问不存在的 manifest.id');
  } finally {
    unregisterTool(toolId);
    skillManager.errors.delete(idB);
  }
});

// ── H14：提示词裁剪方向（保留最新历史，丢最早的）──

test('H14 提示词超预算时保留最新历史、丢弃最早的', async () => {
  const { capPromptToBudget } = await import(pathToFileURL(path.join(APP, 'src', 'prompt.js')).href);
  const head = '【前缀】';
  const section = '\n\n【过去状态】段头说明\n' +
    Array.from({ length: 6 }, (_, i) => `历史消息_${i}_${'x'.repeat(30)}`).join('\n');
  const tail = '\n\n【本次唤醒】最新触发内容';
  const text = head + section + tail;
  // 预算卡到只能放段头 + 2~3 条历史
  const out = capPromptToBudget(text, 120);
  assert.match(out, /历史消息_5/, '最新一条必须保留');
  assert.match(out, /历史消息_4/, '次新一条应保留');
  assert.doesNotMatch(out, /历史消息_0/, '最早一条应被丢弃');
  assert.match(out, /已省略较早的/, '文案与行为一致');
  assert.match(out, /【本次唤醒】/, '尾部段必须保留');
});

test('H14 未超预算时原样返回', async () => {
  const { capPromptToBudget } = await import(pathToFileURL(path.join(APP, 'src', 'prompt.js')).href);
  const text = '短文本\n\n【过去状态】\n一条';
  assert.equal(capPromptToBudget(text, 1000), text);
});

// ── H15 / H16 静态断言 ──

test('H15 主人专属 persona 传给 userPrompt 且 buildUserPrompt 采用', () => {
  const orch = fs.readFileSync(path.join(APP, 'src', 'orchestrator.js'), 'utf8');
  const upStart = orch.indexOf('const userPrompt = this.policy.userPrompt');
  const upBlock = orch.slice(upStart, orch.indexOf('session.systemPrompt =', upStart));
  assert.ok(upBlock.length > 0, 'userPrompt 参数块必须存在');
  // 旧断言只查子串 `persona:` —— 传成 persona:'generic' 或落在注释里都能过。
  // 改为断言精确的 owner 表达式，确保传的是主人专属 persona 而非任意值。
  assert.match(upBlock, /persona:\s*ownerPersona\s*\|\|\s*this\.policy\.persona\(chatKey\)/,
    'userPrompt 必须传 ownerPersona（主人角色卡）');
  const prompt = fs.readFileSync(path.join(APP, 'src', 'prompt.js'), 'utf8');
  assert.match(prompt, /ctx\.persona \|\| personaForChat/, 'buildUserPrompt 须优先用 ctx.persona');
});

test('H16 路由畸形编码解码都有 try/catch 兜底（数量比对，消除空循环恒真）', () => {
  for (const f of ['market.js', 'skills.js']) {
    const src = fs.readFileSync(path.join(APP, 'src', 'routes', f), 'utf8');
    const decodes = src.match(/decodeURIComponent\(match\[1\]\)/g) || [];
    assert.ok(decodes.length > 0, `${f} 应有 decodeURIComponent 调用`);
    // 旧实现用 matchAll 循环内 assert.ok(m) —— matchAll 只会产出匹配项，m 恒真；
    // 若 try 包裹一处都不存在，循环空转，断言被完全跳过。改为数量比对：
    // 被 try 包裹的解码数必须 == 全部解码数，少一处就失败。
    const wrapped = src.match(/try \{\s*(pid|id) = decodeURIComponent\(match\[1\]\);\s*\}\s*catch/g) || [];
    assert.equal(wrapped.length, decodes.length,
      `${f} 每处 decodeURIComponent 都必须在 try/catch 内（解码 ${decodes.length} 处 / try 包裹 ${wrapped.length} 处）`);
  }
});

// ── 第四轮深度审查（N1-N7）回归 ──────────────────────────────────────────

test('N1 畸形 panel 路径（孤立代理项）不触发 URIError，且正常 emoji 保留', async () => {
  const { normalizeManifest } = await import(pathToFileURL(path.join(APP, 'src', 'skills', 'manifest.js')).href);
  const { panelUrl } = await import(pathToFileURL(path.join(APP, 'src', 'skills', 'panel.js')).href);
  // 孤立高/低代理项都不应抛
  for (const evil of ['\uD800.html', '\uDC00.html']) {
    assert.doesNotThrow(() => normalizeManifest({
      id: 'good', name: 'x', version: '1.0.0',
      configSchema: { v: { type: 'action', panel: evil } }
    }), '畸形 panel 不得让清单解析抛异常');
    assert.doesNotThrow(() => panelUrl('good', evil), 'panelUrl 不得抛 URIError');
  }
  // 成对的 emoji 代理项必须完整保留（不能一刀切删掉所有代理项）
  assert.match(panelUrl('good', '😀.html'), /%F0%9F%98%80/, '正常 emoji 编码结果不变');
});

test('N2 省略 id 的提示词段默认 id 带技能前缀，显式 id 原样保留', async () => {
  const { normalizeManifest } = await import(pathToFileURL(path.join(APP, 'src', 'skills', 'manifest.js')).href);
  const a = normalizeManifest({ id: 'skill-a', name: 'A', version: '1.0.0', prompt: { sections: [{ content: 'A' }] } }).manifest;
  const b = normalizeManifest({ id: 'skill-b', name: 'B', version: '1.0.0', prompt: { sections: [{ content: 'B' }] } }).manifest;
  assert.notEqual(a.prompt.sections[0].id, b.prompt.sections[0].id, '默认 id 必须全局唯一');
  assert.equal(a.prompt.sections[0].id, 'skill-a-section-0');
  const c = normalizeManifest({ id: 'skill-c', name: 'C', version: '1.0.0', prompt: { sections: [{ id: 'shared', content: 'C' }] } }).manifest;
  assert.equal(c.prompt.sections[0].id, 'shared', '显式 id 不被改写（保留覆盖语义）');
  const d = normalizeManifest({ id: 'owner-identity', name: 'O', version: '1.0.0', prompt: 'do X' }).manifest;
  assert.equal(d.prompt.sections[0].id, 'owner-identity-main', 'instruction 快捷写法的默认 id 也带前缀');
});

test('N3 GIF 缓存分支与 url 路线共用选路：video 调 gifToVideoDataUrl', () => {
  const src = fs.readFileSync(path.join(APP, 'src', 'tools.js'), 'utf8');
  const cacheBlock = src.slice(src.indexOf('const cached = lookupCachedImage'), src.indexOf('if (m.url)'));
  assert.match(cacheBlock, /isGifBuffer\(cached\.buffer\)/, '用魔数嗅探而非只看 contentType');
  assert.match(cacheBlock, /route === 'video'/, '缓存分支必须识别 video 路线');
  assert.match(cacheBlock, /gifToVideoDataUrl\(cached\.buffer\)/, '缓存分支必须调用视频转换');
  assert.match(cacheBlock, /route === 'gif-image'/, '缓存分支保留抽帧路线');
});

test('N4 壁纸 dim 写入值 /100 对齐 0~0.7 存储口径', () => {
  const chat = fs.readFileSync(path.join(APP, 'src', 'wallpaper', 'chat.js'), 'utf8');
  assert.match(chat, /next\.dim = Math\.max\(0, Math\.min\(0\.7, Math\.round\(Number\(args\.dim\)\) \/ 100\)\)/,
    'dim 必须 /100 并 clamp 到 0~0.7');
  const core = fs.readFileSync(path.join(APP, 'src', 'wallpaper', 'core.js'), 'utf8');
  assert.match(core, /dim: Math\.max\(0, Math\.min\(0\.7,/, 'core 存储口径确为 0~0.7');
});

test('N5 forge 所有草稿写路由锁键统一经 sanitizeDraftId', () => {
  const src = fs.readFileSync(path.join(APP, 'src', 'routes', 'forge.js'), 'utf8');
  const calls = [...src.matchAll(/lockForgeDraft\(res, json, ([^,]+),/g)].map((m) => m[1].trim());
  // 草稿类锁键都应经 sanitize；目标目录锁（targetKey）除外
  for (const k of calls) {
    if (k === 'targetKey') continue;
    assert.match(k, /sanitizeDraftId\(/, `草稿锁键应经 sanitize：${k}`);
  }
});

test('N6 壁纸 project.json 相对路径做目录归属校验', () => {
  const src = fs.readFileSync(path.join(APP, 'src', 'wallpaper', 'core.js'), 'utf8');
  // 2026-11-19 修（第五轮 P3）：safeJoinInside 从 core.js 本地函数提为共享模块
  // lib/paths.js —— theme.js 的主题跟随（preview 复制）与 core.js 的扫描共用
  // 同一道 containment 闸（原实现只在 core.js 有，theme.js 是独立实现漏了）。
  const shared = fs.readFileSync(path.join(APP, 'src', 'wallpaper', 'lib', 'paths.js'), 'utf8');
  assert.match(shared, /export function safeJoinInside/, '归属校验函数应在共享模块');
  assert.match(src, /import \{ safeJoinInside \} from '\.\/lib\/paths\.js';/, 'core 应使用共享模块');
  const scan = src.slice(src.indexOf('const previewAbs'), src.indexOf('const mediaExt'));
  assert.match(scan, /safeJoinInside\(dir,/, 'preview/media 路径须经归属校验');
  assert.doesNotMatch(scan, /path\.join\(dir, (String\(proj\.preview\)|mediaRel)\)/, '不得再直接 join 未校验路径');
  // 主题跟随的 preview 候选同样过闸
  const theme = fs.readFileSync(path.join(APP, 'src', 'wallpaper', 'theme.js'), 'utf8');
  assert.match(theme, /safeJoinInside\(dir, n\)/, 'theme.js 的 preview 候选也须过闸');
});

test('N7 壁纸 Range 尾端 clamp 而非 416', () => {
  const src = fs.readFileSync(path.join(APP, 'src', 'routes', 'wallpaper.js'), 'utf8');
  assert.match(src, /end = Math\.min\(end, st\.size - 1\)/, '尾端须 clamp 到文件末尾');
  const guard = src.slice(src.indexOf('if (!Number.isFinite(start)'), src.indexOf('res.writeHead(206'));
  assert.doesNotMatch(guard, /end >= st\.size/, '不得再对尾端越界回 416');
});

// ── 第五轮深度审查（P1-P5）回归 ──────────────────────────────────────────

test('P1 协议 spawn 失败（pid undefined / error 事件）后状态不卡死、可重启', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { createProtocolLauncher } = await import(pathToFileURL(path.join(APP, 'src', 'protocol-launcher.js')).href);
  // 准备一个"目录探测通过"的假 SnowLuma 目录
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-proto-'));
  fs.writeFileSync(path.join(dir, 'index.mjs'), '// fake');
  fs.writeFileSync(path.join(dir, 'node.exe'), 'MZ');
  // spawn 返回 pid=undefined（模拟 exe 损坏/被拦截）
  let emitErr = null;
  const spawnImpl = (cmd, args, opts) => {
    if (/taskkill/i.test(String(cmd))) { const k = new EventEmitter(); setImmediate(() => k.emit('exit', 0)); return k; }
    const c = new EventEmitter();
    c.pid = undefined;            // ← spawn 失败的信号
    c.killed = false;
    c.stdout = new PassThrough(); c.stderr = new PassThrough();
    emitErr = () => c.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    return c;
  };
  const launcher = createProtocolLauncher({
    getConfig: () => ({ protocol: { launcher: { dir, autoLaunch: false } } }),
    updateConfig: () => ({}), emit: () => {}, log: () => {},
    detectDir: async () => '', spawnImpl
  });
  const r = await launcher.launch({ dir });
  assert.equal(r.ok, false, 'pid undefined 必须回报启动失败，不能假成功');
  assert.equal(launcher.status().running, false, '失败后不得显示运行中');
  if (emitErr) emitErr();           // 异步 error 事件到达，也不该把状态弄乱
  assert.equal(launcher.status().running, false, 'error 事件后仍不显示运行中');
  // 再次启动不被 alreadyRunning 挡住
  const r2 = await launcher.launch({ dir });
  assert.notEqual(r2.alreadyRunning, true, '失败后必须允许重新启动');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('P1b 协议 launch 并发：launching 在 await 前置位，第二个调用被挡', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { createProtocolLauncher } = await import(pathToFileURL(path.join(APP, 'src', 'protocol-launcher.js')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-proto2-'));
  fs.writeFileSync(path.join(dir, 'index.mjs'), '// fake');
  fs.writeFileSync(path.join(dir, 'node.exe'), 'MZ');
  let spawnCount = 0;
  const spawnImpl = (cmd) => {
    spawnCount++;
    const c = new EventEmitter();
    c.pid = 5000 + spawnCount; c.killed = false;
    c.stdout = new PassThrough(); c.stderr = new PassThrough();
    return c;
  };
  // detectDir 故意慢，制造两个 launch 都越过检查的窗口
  let release;
  const gate = new Promise((r) => { release = r; });
  const launcher = createProtocolLauncher({
    getConfig: () => ({ protocol: { launcher: { dir: '', autoLaunch: false } } }),
    updateConfig: () => ({}), emit: () => {}, log: () => {},
    detectDir: async () => { await gate; return dir; }, spawnImpl
  });
  const p1 = launcher.launch({});
  const p2 = launcher.launch({});
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(spawnCount, 1, '并发只能 spawn 一个进程（另一个应被 launching 挡住）');
  assert.equal(r2.ok, false, '并发的第二个调用应被拒绝');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('P2 status-stale 横幅的重新加载按钮有监听器', () => {
  const src = fs.readFileSync(path.join(APP, 'ui', 'app', '00-core.js'), 'utf8');
  const block = src.slice(src.indexOf('const gotoConnectionBtn'), src.indexOf('} else {', src.indexOf('const gotoConnectionBtn')));
  assert.match(block, /banner-reload-btn/, '重建分支必须绑定 reload 按钮');
  assert.match(block, /trySafeNetworkReload/, 'reload 按钮应复用安全重载函数');
});

test('P3 验证码 getInstance 不再循环覆盖 onPass，成功后接力下一个', () => {
  const src = fs.readFileSync(path.join(APP, 'ui', 'app', '10a-captcha.js'), 'utf8');
  assert.doesNotMatch(src, /q\.forEach\(\(cb\) => \{ onPass = cb/, '不得再循环给多个 cb 反复 show');
  assert.match(src, /onPass = pending\.shift\(\)/, '只服务队首');
  assert.match(src, /if \(pending\.length && !loading\) start\(\)/, '成功后接力下一个 pending');
});

test('P4 禁言时长不被"未知时长"降级', () => {
  const src = fs.readFileSync(path.join(APP, 'plugins', 'ban-state', 'index.js'), 'utf8');
  assert.match(src, /keepKnown/, '应有保留已知时长的判据');
  assert.match(src, /const until = keepKnown \? Number\(prev\.until\)/, '已知时长优先保留');
});

// ── 第七轮：检查工具可信度（假 PASS 通道）回归 ────────────────────────────

test('T1 check-package 汇总把 failures 纳入 ok（损坏包不得假 PASS）', () => {
  const src = fs.readFileSync(path.join(APP, 'scripts', 'check-package.mjs'), 'utf8');
  const line = src.match(/const ok = ([^;]+);/);
  assert.ok(line, '找到 ok 汇总表达式');
  assert.match(line[1], /failures\.length === 0/, 'ok 必须包含 failures.length === 0，否则 noteFailure 是假 PASS 通道');
});

test('T2 release-preflight 空测试目录必须 FATAL（门禁 A 不得静默失效）', () => {
  const src = fs.readFileSync(path.join(APP, 'scripts', 'release-preflight.mjs'), 'utf8');
  // 必须存在 !testFiles.length 时 add FATAL 的兜底
  assert.match(src, /if \(!testFiles\.length\) \{[\s\S]{0,200}add\('FATAL', 'resources\/app\/tests'/,
    '零用例必须显式 add FATAL，不能只靠 if (testFiles.length) 跳过');
});
