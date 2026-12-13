// 最终一轮匿名审查（2026-11-26）的回归测试。
//
// 这一轮由两个"完全不知情"的外部审查者提出 11 条，逐条独立复现后确认 8 条为真并修复。
// 本文件锁住其中可自动验证的部分，每条断言都设计成「修复前必挂」。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';

const APP = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const imp = (rel) => pathToFileURL(path.join(APP, rel)).href;

/** 取 [from, to) 片段；找不到就抛错（避免"标记写错了导致断言空跑"的假绿）。 */
const slice = (src, from, to) => {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `找不到起点：${from}`);
  const b = to ? src.indexOf(to, a) : src.length;
  assert.ok(b > a, `找不到终点：${to}`);
  return src.slice(a, b);
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-final-'));
process.env.QQ_AGENT_DATA_DIR = tmp;
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

// ─────────────────────────────────────────────────────────────────────────────
// 1. ReDoS：{n} 精确量词 + 可空分组
// ─────────────────────────────────────────────────────────────────────────────
function loadDoctorFns() {
  const src = read('src/harness/doctor/doctor-tools.js');
  // 两个函数相邻定义，后面紧跟调用点 —— 直接取到调用点之前，避免依赖内部顺序
  const a = src.indexOf('function dangerousNestedRepeat(p)');
  const c = src.indexOf('function probeReDoS(re)');
  const end = src.indexOf('if (dangerousNestedRepeat(pattern))', c);
  assert.ok(a > 0, '必须存在结构化判据');
  assert.ok(c > a, '必须存在 vm 行为探针');
  assert.ok(end > c, '必须存在调用点作为切片终点');
  const factory = new Function('vm', `${src.slice(a, end)}\nreturn { dangerousNestedRepeat, probeReDoS };`);
  return factory(vm);
}

test('ReDoS：{n} 精确量词与可空分组必须被拦（旧判据实测漏放，40 字符即卡死）', () => {
  const { dangerousNestedRepeat: fn } = loadDoctorFns();
  // 这些全部实测过：在 40~60 个字符的输入上回溯 >5s（(a*){20}b 直接打满超时）
  for (const p of ['(a*){20}b', '(a?){25}a{26}b', '(a+){20}b', '(a*)+b', '(\\d?){20}\\d{21}', '(a?){20}b']) {
    assert.ok(fn(p), `危险形态必须拦截：${p}`);
  }
  // 经典形态不能因为改判据而漏掉
  for (const p of ['(a+)+$', '(x*)*$', '(a|a)*$', '(\\w|\\d)*$', '(a|aa)+$', '((a|b)+)+']) {
    assert.ok(fn(p), `经典危险形态必须拦截：${p}`);
  }
  // 合法写法一律放行（实测均 0ms）：互斥交替、非空分组、字面量里的 +*
  for (const p of ['(foo|bar)+', '(error|warn)+', '(warning|error|info)+', '(GET|POST)\\s+',
    '(ab)+', '(ab){20}c', '(ab?){18}c', '(a|b){3}', '(\\+|\\*)+', '([+*])+',
    '(\\d{4})-(\\d{2})', '(?:ab)+', 'https?://', '\\d{2,}', '[a-z]+', '(a+)?b', '(x)?y']) {
    assert.ok(!fn(p), `合法模式不应误伤：${p}`);
  }
});

test('ReDoS：探针兜底仍能拦下静态判据覆盖不到的形态', () => {
  const { dangerousNestedRepeat: stat, probeReDoS } = loadDoctorFns();
  // 2026-11-26 第二轮独立审查后，静态判据补上了“范围量词 / 分组前缀”。
  // 下面这些以前只能靠探针，现在静态就该拦；断言它们防止再次退化。
  for (const p of ['(?:a|a)*b', '(a{2,3}){20}b', '(?:a?){25}a{26}b']) {
    assert.equal(stat(p), true, `${p} 现在应被静态判据拦下`);
  }
  // 仍保留一个“静态刻意不覆盖、只能靠真实执行”的形态，确保探针不是摆设。
  const onlyProbe = '(\\w\\w?){20}b';
  assert.equal(stat(onlyProbe), false, `${onlyProbe} 静态判据应放行（说明探针是必要的）`);
  assert.equal(probeReDoS(new RegExp(onlyProbe, 'i')).ok, false, `探针必须拦下 ${onlyProbe}`);
  // 正常正则不能被探针误杀
  for (const p of ['export function', '(foo|bar)+', '\\d{2,4}-\\d{2}', 'ERROR|WARN']) {
    assert.equal(probeReDoS(new RegExp(p, 'i')).ok, true, `探针不应误杀 ${p}`);
  }
});

test('ReDoS：grepTool 端到端拒绝病态正则，且不影响正常检索', async () => {
  const m = await import(imp('src/harness/doctor/doctor-tools.js'));
  const ctx = { appRoot: APP, dataRoot: path.join(APP, 'data') };
  const bad = m.grepTool(ctx, { kind: 'code', pattern: '(a*){20}b' });
  assert.equal(bad.isError, true, '病态正则必须被拒绝');
  assert.match(bad.content, /嵌套重复/);
  const bad2 = m.grepTool(ctx, { kind: 'code', pattern: '(?:a|a)*b' });
  assert.equal(bad2.isError, true, '探针层也要拒绝');
  assert.match(bad2.content, /指数级回溯/);
  const good = m.grepTool(ctx, { kind: 'code', pattern: 'export function' });
  assert.ok(!good.isError, `正常 pattern 不应被拒：${good.content.slice(0, 80)}`);
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. usage-stats：工具计数与 token 侧统一 max-wins
// ─────────────────────────────────────────────────────────────────────────────
test('usage-stats：工具计数按「优先有计数、再比 totalTokens、再比 endedAt」去重', () => {
  const src = read('src/usage-stats.js');
  const block = slice(src, 'const bestToolById = new Map();', '// 模型身份 = 渠道 + 模型 id');
  assert.ok(block.includes('bestToolById'), '必须用 bestToolById 做 max-wins 选择');
  assert.ok(!block.includes('seenPrunedToolIds'), '「先到先得」的 seenPrunedToolIds 必须已移除');
  // 优先级三段必须齐全，缺任何一段都会退化成另一种口径
  assert.ok(block.includes('hasTc && !prev.hasTc'), '必须优先选带工具计数的行');
  assert.ok(block.includes('total > prev.total'), '同档必须比 totalTokens');
  assert.ok(block.includes('en > prev.endedAt'), '并列必须比 endedAt');
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. fix.rollback 状态守卫
// ─────────────────────────────────────────────────────────────────────────────
test('fix.rollback：未落地的工单拒绝回滚；同一快照只允许回滚一次', async () => {
  const m = await import(imp('src/harness/fix/index.js'));
  m.setup({ config: () => ({ fixEnabled: true }), log: () => {}, appRoot: APP });
  const fixes = path.join(tmp, 'plugin-data', 'self-fix', 'fixes');
  fs.mkdirSync(fixes, { recursive: true });

  // ① 状态 proposed、快照里有 isNew 路径 —— 从未写过盘，回滚必须拒绝
  const dataSafe = path.join(tmp, 'plugin-data', 'tests');
  fs.mkdirSync(dataSafe, { recursive: true });
  const neverApplied = path.join(dataSafe, 'never-applied.txt');
  fs.writeFileSync(neverApplied, 'keep me');
  fs.writeFileSync(path.join(fixes, 'f-never.json'), JSON.stringify({
    id: 'f-never', status: 'proposed', createdAt: Date.now(), proposal: { changes: [] },
    snapshot: { files: [{ scope: 'data', path: 'plugin-data/tests/never-applied.txt', isNew: true }], at: Date.now() }
  }));
  const r1 = await m.providers['fix.rollback']({ fixId: 'f-never' });
  assert.equal(r1.ok, false, '未落地的工单不该允许回滚');
  assert.match(r1.error, /没有落到磁盘上/);
  assert.ok(fs.existsSync(neverApplied), '拒绝回滚时不能删掉任何文件');

  // ② 已落地 → 第一次回滚成功；回滚后文件被重新创建 → 第二次必须拒绝且不删文件
  const target = path.join(dataSafe, 'made.txt');
  fs.writeFileSync(target, 'new');
  fs.writeFileSync(path.join(fixes, 'f-done.json'), JSON.stringify({
    id: 'f-done', status: 'committed', createdAt: Date.now(), proposal: { changes: [] },
    snapshot: { files: [{ scope: 'data', path: 'plugin-data/tests/made.txt', isNew: true }], at: Date.now() }
  }));
  const r2 = await m.providers['fix.rollback']({ fixId: 'f-done' });
  assert.equal(r2.ok, true, '已落地的工单必须能回滚');
  assert.equal(fs.existsSync(target), false, '回滚应删掉 isNew 文件');

  fs.writeFileSync(target, 'recreated by someone else');   // 别的主体重新创建了同名文件
  const r3 = await m.providers['fix.rollback']({ fixId: 'f-done' });
  assert.equal(r3.ok, false, '同一快照第二次回滚必须被拒');
  assert.match(r3.error, /已经回滚过/);
  assert.ok(fs.existsSync(target), '重复回滚不能删掉回滚后重新出现的文件');

  // ③ 部分落地（commit 中途失败）必须仍能回滚 —— 守卫不能写成"只认 committed"
  fs.writeFileSync(path.join(fixes, 'f-partial.json'), JSON.stringify({
    id: 'f-partial', status: 'verified', createdAt: Date.now(), proposal: { changes: [] },
    snapshot: { files: [{ scope: 'data', path: 'plugin-data/tests/made2.txt', isNew: true }], at: Date.now(), partial: true }
  }));
  fs.writeFileSync(path.join(dataSafe, 'made2.txt'), 'half');
  const r4 = await m.providers['fix.rollback']({ fixId: 'f-partial' });
  assert.equal(r4.ok, true, 'partial 快照必须允许回滚');
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. SSE 慢消费者防护
// ─────────────────────────────────────────────────────────────────────────────
test('SSE：单连接积压超过 8MB 时断开，而不是无界缓存', () => {
  const src = read('src/app.js');
  const block = slice(src, 'for (const res of sseClients) {', '// 层接管时把原实现作为 next 传进去');
  assert.ok(block.includes('res.writableLength > 8 * 1024 * 1024'), '必须有积压上限判断');
  assert.ok(block.includes('sseClients.delete(res)'), '超限必须从集合移除');
  assert.ok(block.includes('res.destroy()'), '超限必须真正断开连接（否则内核缓冲照样涨）');
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. 存档页：请求代际 + in-flight 合并 + 防抖 + 按 chatKey 过滤
// ─────────────────────────────────────────────────────────────────────────────
test('存档页：loadChatMessages 有请求代际，迟到响应不得覆盖新数据', () => {
  const src = read('ui/app/04-archive-usage.js');
  const fn = slice(src, 'async function loadChatMessages(key, { keepView = false } = {}) {', '\n}\n\n/**\n * 存档消息列表');
  assert.ok(fn.includes('const mySeq = (state.chatMsgSeq = (state.chatMsgSeq || 0) + 1)'), '必须分配请求代际');
  assert.ok(fn.includes('if (mySeq !== state.chatMsgSeq) return'), '成功路径必须校验代际');
  // catch 里也要校验：过期请求的失败不能盖住新请求的结果
  const catchBlock = slice(fn, '} catch (e) {', '} finally {');
  assert.ok(catchBlock.includes('if (mySeq !== state.chatMsgSeq) return'), '失败路径也要校验代际');
  // finally 只有"最后一次请求"能清飞行标记，否则会把在飞的新请求状态搞乱
  const finallyBlock = slice(fn, '} finally {');
  assert.ok(finallyBlock.includes('if (mySeq === state.chatMsgSeq)'), 'finally 必须按代际判定归属');
});

test('存档页：同一会话不并发拉取，飞行中的刷新被合并成一次补拉', () => {
  const src = read('ui/app/04-archive-usage.js');
  const fn = slice(src, 'async function loadChatMessages(key, { keepView = false } = {}) {', '\n}\n\n/**\n * 存档消息列表');
  assert.ok(fn.includes('} else if (state.chatMsgInFlight) {'), '必须有飞行中判断');
  assert.ok(fn.includes('state.chatMsgQueued = true;'), '飞行中到达的刷新要被合并');
  assert.ok(fn.includes('if (state.chatMsgQueued) {'), '请求结束后要补拉被合并的那次');
});

test('存档页：SSE 刷新走防抖，且按 payload 里的 chatKey 过滤（不再任何群都拉 5000 条）', () => {
  const src = read('ui/app/04-archive-usage.js');
  assert.ok(src.includes('function scheduleChatMessagesRefresh(key) {'), '必须有防抖入口');
  const sched = slice(src, 'function scheduleChatMessagesRefresh(key) {', 'async function selectChat');
  assert.ok(sched.includes('if (state.chatMsgTimer) return;'), '防抖必须合并重复触发');
  assert.ok(sched.includes('setTimeout('), '必须是延迟执行而不是立即拉');
  // loadChats 必须走防抖入口，而不是直接调
  const loadChats = slice(src, 'async function loadChats(', 'async function selectChat');
  assert.ok(loadChats.includes('scheduleChatMessagesRefresh(state.currentChatKey)'), 'loadChats 必须走防抖');
  assert.ok(!loadChats.includes('loadChatMessages(state.currentChatKey, { keepView: true })'), '不能再直接全量拉');

  // 02：payload 就是 chatKey，必须据此决定要不要刷消息详情
  const sse = read('ui/app/02-sse-sessions.js');
  const handler = slice(sse, "es.addEventListener('chat-update', (ev) => {", "es.addEventListener('wallpaper-changed'");
  assert.ok(handler.includes('JSON.parse(ev?.data)'), '必须解析事件 payload');
  assert.ok(handler.includes('refreshMessages: !ck || ck === state.currentChatKey'), '必须按 chatKey 过滤消息刷新');
});

test('存档页：真实执行 —— 飞行中不并发、被合并的补拉一次、迟到响应被丢弃', async () => {
  const src = read('ui/app/04-archive-usage.js');
  const a = src.indexOf('async function loadChatMessages(key, { keepView = false } = {}) {');
  const b = src.indexOf('\n}\n\n/**\n * 存档消息列表', a);
  assert.ok(a > 0 && b > a, '必须能切出 loadChatMessages');
  const factory = new Function(
    'state', 'api', '$', 'esc', 'updateChatMessagesBody', 'renderChatMessages', 'CHAT_MSG_PAGE', 'clearTimeout',
    `${src.slice(a, b + 2)}\nreturn loadChatMessages;`
  );
  const mkState = () => ({ currentChatKey: 'group:1', chatMsgLimit: 100, chatMsgSigKey: '', chatMsgSig: '', chatMessages: [] });
  const noop = () => {};

  // A：飞行中的第二次 keepView 不并发，完成后补拉一次
  {
    const state = mkState();
    const resolvers = [];
    const api = () => new Promise((r) => resolvers.push(r));
    const load = factory(state, api, () => ({ innerHTML: '' }), String, noop, noop, 100, clearTimeout);
    const p1 = load('group:1', { keepView: true });
    const p2 = load('group:1', { keepView: true });
    assert.equal(resolvers.length, 1, '飞行中不得并发第二次请求');
    resolvers[0]({ messages: [{ id: 1 }] });
    await p1; await p2;
    assert.equal(resolvers.length, 2, '被合并的那次要在请求结束后补拉');
    resolvers[1]({ messages: [{ id: 1 }] });
    await new Promise((r) => setTimeout(r, 10));
  }

  // B：新请求先回、旧请求后回 → 旧响应必须被丢弃（修前会覆盖成缺消息的旧快照）
  {
    const state = mkState();
    const resolvers = [];
    const api = () => new Promise((r) => resolvers.push(r));
    const load = factory(state, api, () => ({ innerHTML: '' }), String, noop, noop, 100, clearTimeout);
    const pOld = load('group:1');
    const pNew = load('group:1');
    resolvers[1]({ messages: [{ id: 'new' }] });
    await pNew;
    assert.deepEqual(state.chatMessages, [{ id: 'new' }], '新响应应落地');
    resolvers[0]({ messages: [{ id: 'old' }] });
    await pOld;
    assert.deepEqual(state.chatMessages, [{ id: 'new' }], '迟到的旧响应不能覆盖新数据');
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. 桌宠：时钟回拨
// ─────────────────────────────────────────────────────────────────────────────
test('桌宠：时钟回拨不再让配额永久判满 / 自动观察永久停摆', () => {
  const src = read('plugins/desktop-pet/lib/service.js');
  // 小时配额：未来时间戳不计入
  const quota = slice(src, 'function quotaReason(at) {', 'async function observeNow');
  assert.ok(quota.includes('t <= at && at - t < 3600000'), '配额过滤必须排除落在未来的时间戳');
  // tick：检测回拨并重置计时基准
  const tick = slice(src, 'function tick() {', 'function start()');
  assert.ok(tick.includes('const rewound = at < lastTick - 5000;'), '必须检测时钟回拨');
  assert.ok(tick.includes('if (rewound) {'), '必须对回拨做处理');
  assert.ok(tick.includes('lastAuto = at;'), '回拨后必须重置自动观察间隔基准');
  assert.ok(tick.includes('runtime.backoffUntil = at'), '回拨后必须解除落在未来的退避');
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. mem-layered：检索 fail-closed、待办隔离、预算跨天、空注入
// ─────────────────────────────────────────────────────────────────────────────
test('mem-layered：memory.search 缺 chatKey 必须拒绝（不再默认全库检索）', async () => {
  const m = await import(imp('plugins/mem-layered/index.js'));
  for (const args of [{ query: '火锅' }, { query: '火锅', chatKey: '' }, { query: '火锅', chatKey: null }]) {
    const r = m.providers['memory.search'](args);
    assert.equal(r.ok, false, `缺 chatKey 必须拒绝：${JSON.stringify(args)}`);
    assert.match(r.error, /chatKey/);
    assert.deepEqual(r.hits, [], '拒绝时不能返回任何命中');
  }
  const ok = m.providers['memory.search']({ query: '火锅', chatKey: 'group:1' });
  assert.equal(ok.ok, true, '正常传 chatKey 必须可用');
});

test('mem-layered：待办严格按会话隔离，空 chatKey 不串会话也不可跨群销单', async () => {
  const { Pending } = await import(imp('plugins/mem-layered/lib/pending.js'));
  const root = fs.mkdtempSync(path.join(tmp, 'todos-'));
  const p = new Pending(root, () => ({}));
  p.add({ chatKey: 'group:1', text: '买牛奶' });
  p.add({ chatKey: 'group:2', text: '交电费' });

  // 注入一条 chatKey 为空的脏数据（旧版本写入/外部改写）
  const file = path.join(root, 'todos.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.todos.push({ id: 'tx', chatKey: '', text: '脏数据', createdAt: Date.now(), updatedAt: Date.now(), expiresAt: Date.now() + 3600e3 });
  fs.writeFileSync(file, JSON.stringify(data));

  assert.deepEqual(p.list({}), [], '没有 chatKey 时不能返回任何会话的待办');
  assert.deepEqual(p.list({ chatKey: '' }), [], '空 chatKey 同上');
  const g1 = p.list({ chatKey: 'group:1' });
  assert.equal(g1.length, 1, '只应看到本群的待办');
  assert.equal(g1[0].text, '买牛奶');
  assert.ok(!g1.some((t) => t.text === '脏数据'), '空 chatKey 的脏数据不能出现在任何会话里');

  const bad = p.done({ text: '买牛奶' });
  assert.equal(bad.ok, false, '没有 chatKey 不能销单');
  assert.match(bad.error, /chatKey/);
  assert.equal(p.list({ chatKey: 'group:1' }).length, 1, '被拒绝的销单不能真的删掉东西');

  assert.equal(p.done({ chatKey: 'group:2', text: '交电费' }).ok, true, '本群销单应成功');
});

test('mem-layered：预算 report 跨天先重置，不再把今天的量记进昨天', async () => {
  const { Budget } = await import(imp('plugins/mem-layered/lib/budget.js'));
  const root = fs.mkdtempSync(path.join(tmp, 'budget-'));
  const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const today = dayKey(new Date());
  const yesterday = dayKey(new Date(Date.now() - 86400000));
  const b = new Budget(root, () => ({}));

  // ⚠️ 必须**直接构造"长驻实例"状态**，不能靠预写文件再 new ——
  //    构造函数里的 #read() 本身就会跨天重置，那样会掩盖 report 的问题，
  //    让这个用例变成假绿（第一版就是这么写的，反向验证时抓到的）。
  //    真实场景是：插件常驻跨过 00:00，内存里还是昨天的累计。
  b.data = { version: 1, day: yesterday, totalPrompt: 100, totalCached: 0, chats: { 'group:1': { prompt: 100, cached: 0, at: Date.now() } } };

  b.report('group:1', { promptTokens: 7 });
  assert.equal(b.data.day, today, 'report 必须把数据日切到今天');
  assert.equal(b.data.totalPrompt, 7, '今天的累计只能是本次上报的量（修前会是 107）');
  assert.equal(b.data.chats['group:1'].prompt, 7, '会话级累计同样必须重置');

  // shouldReduce 也要用同一套重置逻辑（两条路径口径必须一致）
  b.data = { version: 1, day: yesterday, totalPrompt: 999, totalCached: 0, chats: {} };
  b.shouldReduce('group:1');
  assert.equal(b.data.day, today, 'shouldReduce 也要跨天重置');
  assert.equal(b.data.totalPrompt, 0, '重置后累计归零');
});

test('mem-layered：时钟回拨后预算节流不会永久不落盘（≤20 秒的恢复窗口）', async () => {
  const { Budget } = await import(imp('plugins/mem-layered/lib/budget.js'));
  const root = fs.mkdtempSync(path.join(tmp, 'budget-clock-'));
  const b = new Budget(root, () => ({}));
  // 模拟"上次写入发生在未来"（NTP 回校 / 用户改表）：裸减法为负，旧实现会一直 return。
  b.lastWriteAt = Date.now() + 2 * 3600 * 1000;
  b.report('group:1', { promptTokens: 7 });
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'budget.json'), 'utf8'));
  assert.equal(saved.totalPrompt, 7, '回拨后也必须把预算落盘，不能只活在内存里');
});

test('mem-layered：注入段被全部裁掉时必须返回空串，不能返回两个换行', () => {
  const src = read('plugins/mem-layered/index.js');
  const block = slice(src, 'const clipped = clipParts(parts, s);', 'recalled,');
  assert.ok(block.includes("const body = clipped.text ? `\\n\\n${clipped.text}` : '';"),
    '必须按「裁剪后还有没有内容」判断');
  assert.ok(!block.includes('parts.length ?'), '不能再按裁剪前的 parts.length 判断（全部裁掉时它仍 > 0）');
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. 桌宠对话窗：只允许发送用户亲自选过的文件
// ─────────────────────────────────────────────────────────────────────────────
test('桌宠 IPC：qqa-chat:send 只放行经过选择流程的文件路径', () => {
  const src = read('electron/desktop-pet.js');
  assert.ok(src.includes('const pickedChatFiles = new Map();'), '必须有"已选文件"登记表');
  const send = slice(src, "handleChat('qqa-chat:send'", "handleChat('qqa-chat:pick-files'");
  assert.ok(send.includes('partitionPickedFiles(incoming, isPickedFile)'), 'send 必须逐个校验来源');
  assert.ok(send.includes('这些文件的选择已过期'), '来源不明/过期时必须明确报错');
  // 两个合法来源都要登记
  const pick = slice(src, "handleChat('qqa-chat:pick-files'", "handleChat('qqa-chat:path-for'");
  assert.ok(pick.includes('rememberPickedFile(p)'), 'pick-files 必须登记');
  const pathFor = slice(src, "handleChat('qqa-chat:path-for'", "listen('qqa-pet:model-loaded'");
  assert.ok(pathFor.includes('rememberPickedFile(p)'), '拖放取路径也必须登记');
});
