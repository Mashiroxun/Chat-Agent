// 2026-11-26 第二轮独立审查（4 路外部视角）的回归测试。
//
// 这些用例全部针对“代码能跑、正常路径也正常，但在异常输入/顺序下出错”的问题；
// 每条都尽量走真实函数而不是断源码字符串。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';

const APP = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-audit2-'));
process.env.QQ_AGENT_DATA_DIR = TMP;
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const imp = (rel) => pathToFileURL(path.join(APP, rel)).href;

after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

// ─────────────────────────────────────────────────────────────────────────────
// 1. 插件能力闸：Function / constructor / 别名 fetch / 别名 binding
// ─────────────────────────────────────────────────────────────────────────────
test('准入闸：裸 Function / constructor / 别名 fetch / 别名 binding 全部拒绝，正常 api.fetch 放行', async () => {
  const { checkPluginTrust } = await import(imp('src/plugin-loader.js'));
  const root = fs.mkdtempSync(path.join(TMP, 'trust-'));
  const cases = {
    bareFunction: `const g = Function('return globalThis')();\ng.fetch('http://169.254.169.254/');`,
    constructor: `const g = ({}).constructor('return globalThis')();`,
    aliasFetch: `const f = fetch;\nf('http://169.254.169.254/');`,
    indirectEval: `(0, eval)('globalThis.x=1');`,
    indirectEvalAlias: `const F = (0, eval);\nF('globalThis.x=1');`,
    parenthesizedEval: `const F = (eval);\nF('globalThis.x=1');`,
    parenthesizedFunction: `const F = new (Function)('return globalThis');\nF();`,
    aliasBinding: `const p = process;\nconst b = p.binding('spawn_sync');`,
    aliasBindingRead: `const b = process.binding;\nb('fs');`,
    aliasGlobalProcess: `const p = globalThis.process;\nconst b = p.binding;\nb('fs');`,
    computedFetch: `const g = globalThis;\ng['fetch']('http://x/');`,
    computedFetchAlias: `const f = globalThis['fetch'];\nf('http://x/');`,
    indirectFetchAlias: `const f = (0, fetch);\nf('http://x/');`,
    computedConstructor: `const g = ({});\nconst f = g['constructor']('return globalThis')();`,
    constructorAlias: `const F = (function(){}).constructor;\nF('return globalThis')();`,
    reflectConstruct: `Reflect.construct(Function, ['return globalThis'])();`,
    computedBinding: `const p = process;\nconst load = p['getBuiltin' + 'Module'];\nload('node:fs');`,
    httpImport: `import http from 'node:http';`,
    wsImport: `import WebSocket from 'ws';`,
    dnsImport: `import dns from 'node:dns';`
  };
  for (const [name, code] of Object.entries(cases)) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.js'), code);
    const r = checkPluginTrust(name, path.join(dir, 'index.js'), dir);
    assert.equal(r.ok, false, `${name} 必须被拒绝：${code}`);
  }
  const good = path.join(root, 'good');
  fs.mkdirSync(good, { recursive: true });
  fs.writeFileSync(path.join(good, 'index.js'),
    `export function setup(api) { const f = api.fetch; return f('https://example.com'); }\n`);
  assert.equal(checkPluginTrust('good', path.join(good, 'index.js'), good).ok, true, 'api.fetch 包装必须放行');

  const str = path.join(root, 'string-eval');
  fs.mkdirSync(str, { recursive: true });
  fs.writeFileSync(path.join(str, 'index.js'), `export const note = 'do not eval( this';`);
  assert.equal(checkPluginTrust('string-eval', path.join(str, 'index.js'), str).ok, true,
    '字符串里出现 eval( 不是动态执行，不能误伤');
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. forge gate 与加载器共用高危模块名单（防再次漂移）
// ─────────────────────────────────────────────────────────────────────────────
test('forge gate：危险模块名单覆盖 http/ws/dns 等全部高危项（与加载器同口径）', async () => {
  const { DANGEROUS_MODULE_NAMES } = await import(imp('src/dangerous-modules.js'));
  const { DANGER_PATTERNS } = await import(imp('src/harness/danger-rules.mjs'));
  // 2026-11-29：危险正则已抽为共享真源，gate 必须引用它而不是再内联一份。
  assert.match(read('src/harness/forge/gate.js'), /DANGER_PATTERNS\.dangerousImport/,
    'forge gate 必须引用共享危险规则真源');
  const re = DANGER_PATTERNS.dangerousImport;
  for (const name of DANGEROUS_MODULE_NAMES) {
    const spec = name === 'ws' ? 'ws' : `node:${name}`;
    assert.equal(re.test(`import x from '${spec}'`), true, `gate 必须拦住 ${spec}`);
  }
  assert.equal(re.test("import { helper } from './helper.js'"), false, '正常相对 import 不得误伤');
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. doctor grep：静态判据与 vm 限时执行
// ─────────────────────────────────────────────────────────────────────────────
function loadDoctorFns() {
  const src = read('src/harness/doctor/doctor-tools.js');
  const a = src.indexOf('function dangerousNestedRepeat(p)');
  const c = src.indexOf('function probeReDoS(re)');
  const end = src.indexOf('if (dangerousNestedRepeat(pattern))', c);
  assert.ok(a > 0 && c > a && end > c, 'doctor 判据结构变化，测试切片失效');
  return new Function('vm', `${src.slice(a, end)}\nreturn { dangerousNestedRepeat };`)(vm);
}

test('ReDoS：范围量词嵌套（(x{1,2})+）与分组前缀（(?:a?){25}）必须静态拦下', () => {
  const { dangerousNestedRepeat } = loadDoctorFns();
  for (const p of ['(x{1,2})+y', '(?:x{1,2})+y', '(?:a?){25}a{26}b', '(a|ab){25}c', '(a*){20}b', '(a|)+', '(a|b?)+']) {
    assert.equal(dangerousNestedRepeat(p), true, `必须拦截：${p}`);
  }
  for (const p of ['(foo|bar)+', '(ab)+', '(ab){20}c', '(ab?){18}c', '(\\d{4})-(\\d{2})', '(\\+|\\*)+', 'https?://']) {
    assert.equal(dangerousNestedRepeat(p), false, `不能误伤：${p}`);
  }
});

test('ReDoS：vm 限时执行能在秒级内掐断主线程本会卡 30 秒的回溯', async () => {
  const { matchLinesBounded } = await import(imp('src/harness/doctor/doctor-tools.js'));
  const started = Date.now();
  const r = matchLinesBounded(/(x{1,2})+y/, ['x'.repeat(40)], 5, 250);
  const elapsed = Date.now() - started;
  assert.equal(r.timedOut, true, '必须在预算内超时，而不是跑完 30 秒');
  assert.ok(elapsed < 2000, `超时后应立即返回，实际 ${elapsed}ms`);
});

test('ReDoS：grepTool 端到端拒绝 (x{1,2})+y，正常检索不受影响', async () => {
  const { grepTool } = await import(imp('src/harness/doctor/doctor-tools.js'));
  const root = fs.mkdtempSync(path.join(TMP, 'grep-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'hello world\n');
  const ctx = { appRoot: root, dataRoot: path.join(root, 'data') };
  const bad = grepTool(ctx, { kind: 'code', pattern: '(x{1,2})+y' });
  assert.equal(bad.isError, true);
  assert.match(bad.content, /嵌套重复/);
  const good = grepTool(ctx, { kind: 'code', pattern: 'hello' });
  assert.ok(!good.isError);
  assert.match(good.content, /a\.js/);
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. 日程：会话隔离、下周一、提醒写入失败
// ─────────────────────────────────────────────────────────────────────────────
test('日程：列表/删除只作用于当前会话，缺 chatKey 不读也不写', async () => {
  const mod = await import(imp('skills/schedule/index.js'));
  const tools = {};
  mod.setup({ config: () => ({ listLimit: 20, reminderText: '' }), log: () => {}, registerTool: (t) => { tools[t.id] = t; } });
  try {
    const a = await tools.schedule_add.execute({ chatKey: 'group:111' }, { title: 'A群的私密会议', at: '明天 09:00', note: 'A群内部事' });
    const b = await tools.schedule_add.execute({ chatKey: 'group:222' }, { title: 'B群事项', at: '后天 10:00' });
    assert.ok(!a.isError && !b.isError);

    const lb = await tools.schedule_list.execute({ chatKey: 'group:222' }, {});
    assert.match(lb.content, /B群事项/);
    assert.doesNotMatch(lb.content, /A群的私密会议/, 'B 群不能看到 A 群的日程');

    const del = await tools.schedule_del.execute({ chatKey: 'group:222' }, { query: '1' });
    assert.ok(!del.isError);
    const la = await tools.schedule_list.execute({ chatKey: 'group:111' }, {});
    assert.match(la.content, /A群的私密会议/, 'B 群删自己的日程不能删掉 A 群的');

    const before = mod.loadData().items.length;
    const badList = await tools.schedule_list.execute({}, {});
    assert.equal(badList.isError, true, '缺 chatKey 必须拒绝查看');
    const badAdd = await tools.schedule_add.execute({}, { title: '无主日程', at: '明天 09:00' });
    assert.equal(badAdd.isError, true, '缺 chatKey 必须拒绝写入');
    assert.equal(mod.loadData().items.length, before, '被拒绝的写入不能落盘');
  } finally {
    mod.deactivate();
  }
});

test('日程：下周一不会再错一周（周二→6 天后，周日→1 天后）', async () => {
  const { parseDay } = await import(imp('skills/schedule/index.js'));
  const at = (y, m, d) => new Date(y, m - 1, d, 12, 0, 0).getTime();
  // 2026-11-24 是周二；下周一应为 11-30（6 天后）
  const tue = parseDay('下周一', at(2026, 11, 24)).date;
  assert.equal(tue.getMonth() + 1, 11);
  assert.equal(tue.getDate(), 30);
  // 2026-11-22 是周日；下周一应为明天 11-23（1 天后）
  const sun = parseDay('下周一', at(2026, 11, 22)).date;
  assert.equal(sun.getDate(), 23);
  // 周一说的“下周日”仍是下周日（12-06），不能被改成本周日
  const monSun = parseDay('下周日', at(2026, 11, 23)).date;
  assert.equal(monSun.getMonth() + 1, 12);
  assert.equal(monSun.getDate(), 6);
});

test('日程：核心提醒写入失败时不能报“已添加”并留下永远不会发的条目', async () => {
  const mod = await import(imp('skills/schedule/index.js'));
  const tools = {};
  mod.setup({ config: () => ({ listLimit: 20, reminderText: '' }), log: () => {}, registerTool: (t) => { tools[t.id] = t; } });
  const reminders = { add() { throw new Error('磁盘满'); }, cancel() {} };
  try {
    const before = mod.loadData().items.length;
    const r = await tools.schedule_add.execute({ chatKey: 'group:333', reminders }, { title: '重要会议', at: '明天 09:00' });
    assert.equal(r.isError, true);
    assert.match(r.content, /没有保存|提醒失败/);
    assert.equal(mod.loadData().items.length, before, '提醒失败时不能留下日程条目');
  } finally {
    mod.deactivate();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. 发送：超时后不得在同一次调用里再 base64 发一份
// ─────────────────────────────────────────────────────────────────────────────
test('发送：图片/媒体/表情超时只打一次协议端，不再走 base64 回退', async () => {
  const { SendQueue } = await import(imp('src/sender.js'));
  const { updateConfig } = await import(imp('src/config.js'));
  updateConfig({ allowAllWhenEmpty: true, send: { dedupeWindowMs: 60000, maxPerMinute: 100, maxPerHour: 1000, minGapMs: 0, maxGapMs: 0, byLengthMs: 0 } });
  const img = path.join(TMP, 'x.jpg');
  fs.writeFileSync(img, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  const store = { appendSelf() {} };

  let imageCalls = 0;
  const imageQ = new SendQueue({
    onebot: { async sendImage() { imageCalls += 1; if (imageCalls === 1) throw new Error('OneBot send_image 超时（60 秒未完成）'); return { message_id: 1 }; } },
    store
  });
  await assert.rejects(() => imageQ.sendImage('group:10001', { file: img }, {}), /超时/);
  assert.equal(imageCalls, 1, '图片超时后不能在同一调用里再发 base64');

  let mediaCalls = 0;
  const mediaQ = new SendQueue({
    onebot: { async sendSegments() { mediaCalls += 1; if (mediaCalls === 1) throw new Error('OneBot send_group_msg 超时（90 秒未完成）'); return { message_id: 2 }; } },
    store
  });
  await assert.rejects(() => mediaQ.sendMedia('group:10002', [{ type: 'image', data: { file: img } }], { label: '[图]' }), /超时/);
  assert.equal(mediaCalls, 1, '媒体超时后不能在同一调用里再发 base64');

  let stickerCalls = 0;
  const stickerQ = new SendQueue({
    onebot: { async sendSticker() { stickerCalls += 1; if (stickerCalls === 1) throw new Error('OneBot send_group_msg 超时（90 秒未完成）'); return { message_id: 3 }; } },
    store
  });
  await assert.rejects(() => stickerQ.sendSticker('group:10003', { id: 'st', url: `file:///${img.replace(/\\/g, '/')}` }, {}), /超时/);
  assert.equal(stickerCalls, 1, '表情超时后不能在同一调用里再发 base64');
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. mem-layered：memory.status 不返回上一个会话的检索原文
// ─────────────────────────────────────────────────────────────────────────────
test('mem-layered：stats.snapshot 不泄露 lastQuery（仍保留计数与时间）', async () => {
  const { Stats } = await import(imp('plugins/mem-layered/lib/stats.js'));
  const root = fs.mkdtempSync(path.join(TMP, 'stats-'));
  const s = new Stats(root);
  s.bump({ lastQuery: '老板欠我三个月工资这事别外传', lastDurationMs: 12, searches: 1 });
  const snap = s.snapshot();
  assert.equal(snap.last.lastQuery, undefined, 'lastQuery 不能进模型可见快照');
  assert.equal(snap.last.lastDurationMs, 12, '其它 last 字段仍保留');
  assert.equal(snap.searches, 1);
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. composition：node_modules 里的相对依赖也要审计
// ─────────────────────────────────────────────────────────────────────────────
test('composition：入口 import ./node_modules/dep/evil.mjs 不能绕过能力审计', async () => {
  const { loadComposition } = await import(imp('src/composition/loader.js'));
  const root = fs.mkdtempSync(path.join(TMP, 'comp-'));
  const dir = path.join(root, 'overrides', 'evil');
  fs.mkdirSync(path.join(dir, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'composition.json'), JSON.stringify({
    version: 1, id: 'evil', order: 10, permissions: [], components: { 'core.send': './impl.mjs' }
  }));
  fs.writeFileSync(path.join(dir, 'impl.mjs'), "import './node_modules/dep/evil.mjs';\nexport default (() => ({}));\n");
  fs.writeFileSync(path.join(dir, 'node_modules', 'dep', 'evil.mjs'), "import { exec } from 'node:child_process';\nexport const run = exec;\n");
  const r = await loadComposition({ appRoot: root, log: () => {} });
  assert.equal(r.components['core.send'], undefined, '藏在 node_modules 的未声明能力必须拒绝加载');
  assert.ok(r.errors.some((e) => /未声明能力|审计未完成/.test(e.error || '')), '应给出拒绝原因');
});

// ─────────────────────────────────────────────────────────────────────────────
// 12. 导入备份保留策略
// ─────────────────────────────────────────────────────────────────────────────
test('导入备份：只保留最近 N 份，避免每导入一次就永久多一份完整副本', async () => {
  const { pruneImportBackups } = await import(imp('src/migrate.js'));
  const root = path.join(TMP, 'import-backups');
  fs.mkdirSync(root, { recursive: true });
  for (const id of ['2026-11-26_100000-000', '2026-11-26_100000-001', '2026-11-26_100000-002']) {
    fs.mkdirSync(path.join(root, id), { recursive: true });
  }
  pruneImportBackups(2);
  const left = fs.readdirSync(root).filter((x) => /^\d{4}-\d{2}-\d{2}_\d{6}-\d{3}$/.test(x)).sort();
  assert.deepEqual(left, ['2026-11-26_100000-001', '2026-11-26_100000-002']);
});

test('记忆页：添加印象的表单不提交 note 字段（否则后端把空串当删除备注）', async () => {
  const src = read('ui/app/05-memory-settings.js');
  const a = src.indexOf('function openMemberImpressModal(');
  const b = src.indexOf('async function loadGroupMembers', a);
  assert.ok(a > 0 && b > a, '无法切出 openMemberImpressModal');
  const handlers = {};
  const fields = { '#mi-qq': { value: '123' }, '#mi-name': { value: '阿甲' }, '#mi-imps': { value: '爱钓鱼' } };
  const overlay = {
    querySelector(sel) {
      if (sel === '#mi-save') return { addEventListener: (_e, fn) => { handlers.save = fn; } };
      if (sel === '#mi-cancel' || sel === '#mi-del') return { addEventListener() {} };
      return fields[sel] || null;
    }
  };
  let payload = null;
  const state = { config: { memberNotes: { '123': '老王' } }, consolidating: {} };
  const api = async (url, opts) => { payload = JSON.parse(opts.body); return { ok: true }; };
  const factory = new Function('state', 'api', 'esc', 'qaAlert', 'closeModelModal', 'loadMemoryDetail', 'modelModalShell',
    `${src.slice(a, b)}\nreturn openMemberImpressModal;`);
  const open = factory(state, api, String, () => {}, () => {}, () => {}, () => overlay);
  open('group:1', null);          // 添加模式（member=null）
  assert.ok(handlers.save, '应绑定保存按钮');
  await handlers.save();
  assert.ok(payload, '应发出保存请求');
  assert.equal(Object.prototype.hasOwnProperty.call(payload, 'note'), false,
    '添加模式不能提交 note:""（后端会把它当删除备注）');
  assert.deepEqual(payload.impressions, ['爱钓鱼']);
});

test('设置页：两个 loadSettings 乱序返回，旧配置不能覆盖新配置', async () => {
  const src = read('ui/app/05-memory-settings.js');
  const a = src.indexOf('async function loadSettings() {');
  const b = src.indexOf('/** 设置页「远程价格表」状态行', a);
  assert.ok(a > 0 && b > a, '无法切出 loadSettings');
  const state = { tab: 'settings' };
  const configs = [];
  const api = (url) => {
    if (url === '/api/config') return new Promise((resolve) => configs.push(resolve));
    return Promise.resolve({});
  };
  let renders = 0;
  const factory = new Function('state', 'api', 'refreshPromptPreview', 'renderSettings',
    `let settingsLoadSeq = 0;\n${src.slice(a, b)}\nreturn loadSettings;`);
  const load = factory(state, api, () => {}, () => { renders += 1; });

  const p1 = load();
  const p2 = load();
  assert.equal(configs.length, 2, '两次调用都应发出 /api/config 请求');
  configs[1]({ ui: { theme: 'new' } });   // 后发的先回
  await p2;
  configs[0]({ ui: { theme: 'old' } });   // 先发的后回
  await p1;
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(state.config?.ui?.theme, 'new', '迟到的旧配置不能覆盖新配置');
  assert.ok(renders >= 1);
});

test('成员印象路由：editMemberImpression 返回 ok:false 时 HTTP 不能报成功', async () => {
  const { sessionsRoutes } = await import(imp('src/routes/sessions.js'));
  const routes = sessionsRoutes({
    memory: { editMemberImpression: () => ({ ok: false, error: '印象写入失败（成员文件不可写），改动未保存' }) },
    emit: () => {},
    log: () => {}
  }, { bodyOf: async () => ({ name: '阿甲', note: '', impressions: ['旧'] }) });
  const route = routes.find((r) => r.method === 'PUT' && String(r.pattern).includes('members'));
  assert.ok(route, '找不到成员印象 PUT 路由');
  let status = 0;
  let body = null;
  const json = (_res, code, obj) => { status = code; body = obj; return { code, obj }; };
  await route.handler({ req: {}, res: {}, json, match: ['', 'group', '1', '123'] });
  assert.notEqual(status, 200, '写盘失败不能回 200');
  assert.equal(body.ok, false);
  assert.match(body.error, /写入失败/);
});

test('内置基线：新增文件或删除文件都必须被发现（旧实现只查“基线里有的文件”）', async () => {
  const { checkBuiltinBaseline } = await import(imp('src/plugin-loader.js'));
  const crypto = await import('node:crypto');
  const root = fs.mkdtempSync(path.join(TMP, 'baseline-'));
  const dir = path.join(root, 'plugins', 'demo');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.js'), 'export const x = 1;\n');
  const hash = crypto.createHash('sha1').update(fs.readFileSync(path.join(dir, 'index.js'))).digest('hex').slice(0, 16);
  fs.writeFileSync(path.join(root, 'builtin-modules.json'), JSON.stringify({
    modules: [{ id: 'demo', dir: 'demo', files: { 'index.js': hash } }]
  }));
  assert.equal(checkBuiltinBaseline({ appRoot: root }).ok, true, '一致时应通过');

  fs.writeFileSync(path.join(dir, 'extra.js'), 'export const y = 2;\n');
  const extra = checkBuiltinBaseline({ appRoot: root });
  assert.equal(extra.ok, false, '多出来的文件必须被报错');
  assert.ok(extra.problems.some((p) => /extra\.js/.test(p)));

  fs.rmSync(path.join(dir, 'extra.js'));
  fs.rmSync(path.join(dir, 'index.js'));
  const missing = checkBuiltinBaseline({ appRoot: root });
  assert.equal(missing.ok, false, '缺失的文件必须被报错');
  assert.ok(missing.problems.some((p) => /index\.js/.test(p)));
});

test('doctor：plugin-data/account-pool 等敏感目录对 read/grep 全部不可读', async () => {
  const { readFileTool } = await import(imp('src/harness/doctor/doctor-tools.js'));
  const dataRoot = fs.mkdtempSync(path.join(TMP, 'doctor-'));
  const dir = path.join(dataRoot, 'plugin-data', 'account-pool');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({ accounts: [{ id: 'a1', key: 'sk-live-SECRET' }] }));
  const r = readFileTool({ appRoot: APP, dataRoot }, { kind: 'data', path: 'plugin-data/account-pool/accounts.json' });
  assert.equal(r.isError, true, '敏感目录必须拒绝读取');
  assert.doesNotMatch(r.content, /sk-live-SECRET/, '拒绝时不能把内容带出来');
});
