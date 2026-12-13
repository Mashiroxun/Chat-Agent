// 2026-11-25 深度挖掘：零测试触碰模块审查后的回归网。
// 这批文件此前从未被任何测试 import，本轮修了 1×P1、4×P2、若干 P3。
// 可直接调用的用真实函数实测；不宜实例化的用源码契约钉住关键修复。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const slice = (src, from, to) => {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `找不到起点：${from}`);
  const b = src.indexOf(to, a);
  assert.ok(b > a, `找不到终点：${to}`);
  return src.slice(a, b);
};

test('P1 ReDoS：新判据拦住交替嵌套，且不误伤正常正则', () => {
  const src = read('src/harness/doctor/doctor-tools.js');
  // 2026-11-26 复审：一刀切的 NESTED_REPEAT 已换成精准判据 dangerousNestedRepeat ——
  // 它能拦住危险模式，又不再误伤 (foo|bar)+ 这类互斥交替（见 deep-audit6）。
  const start = src.indexOf('function dangerousNestedRepeat(p)');
  const end = src.indexOf('if (dangerousNestedRepeat(pattern))', start);
  assert.ok(start > 0 && end > start, '必须存在增强后的嵌套重复判据');
  const fn = new Function(src.slice(start, end) + '; return dangerousNestedRepeat;')();
  for (const danger of ['(a+)+$', '(x*)*$', '(a|a)*$', '(\\w|\\d)*$', '(a|aa)+$', '((a|b)+)+']) {
    assert.ok(fn(danger), `危险模式应被拦截：${danger}`);
  }
  for (const safe of ['(ab)+', '[a-z]+', '(foo|bar)', '\\d{2,}', '(a|b){3}', 'https?://', '(?:ab)+']) {
    assert.ok(!fn(safe), `正常模式不应误伤：${safe}`);
  }
  // 单行截断仍在（只负责少做无用功）；真正的兜底是 vm 限时执行。
  const scan = slice(src, 'const lines = text.split', 'if (matched.timedOut)');
  assert.ok(scan.includes('longLinesTruncated++'), '超长单行必须被截断并记账');
  assert.ok(scan.includes('matchLinesBounded('), '真正的正则执行必须在 vm 限时函数里');
});

test('P2 目录列取 fallback 补齐敏感禁令（node_modules/.env/account.json/..）', () => {
  const src = read('src/harness/doctor/doctor-tools.js');
  const fb = slice(src, 'const rr = resolveSafe(dirRaw, kind, ctx);', 'const spec = READ_ROOTS[kind];');
  assert.ok(fb.includes("dirRaw.split('/').includes('..')"), '必须挡 ..');
  assert.ok(fb.includes('node_modules'), '必须挡 node_modules');
  assert.ok(fb.includes('\\.env$'), '必须挡 .env');
  assert.ok(fb.includes('account\\.json'), '必须挡 account.json');
  assert.ok(fb.includes('isForbiddenInternalRel(dirRaw)'), '必须挡内部审批目录');
  // logs 列目录分支（在 listFilesTool 内）必须 realpath —— 注意文件里有多处
  // `if (kind === 'logs')`，要从 listFilesTool 起算才取到列目录那一段
  const listFn = slice(src, 'export function listFilesTool(', 'export function findFilesTool');
  const logs = slice(listFn, "if (kind === 'logs') {", '} else {');
  assert.ok(logs.includes('fs.realpathSync(base)') && logs.includes('fs.realpathSync(cand)'),
    'logs 列目录必须 realpath 后再比对，不能只做字符串 resolve');
});

test('P2 readFile from/to 非法输入不再返回空内容+误导头部', () => {
  const src = read('src/harness/doctor/doctor-tools.js');
  const block = slice(src, 'const fromNum = Number(args.from_line);', 'let slice = allLines.slice');
  assert.ok(block.includes('Number.isFinite(toNum)'), 'to_line 必须校验有限数');
  assert.ok(block.includes('if (to < from) to = from;'), '范围颠倒时不能返回空切片');
  assert.ok(block.includes('from > totalLines'), '超出范围应明确报错');
});

test('P3 fileFilter 通配符 ? 是字面量（非回溯 glob 不再转正则）', async () => {
  const src = read('src/harness/doctor/doctor-tools.js');
  assert.ok(src.includes('function wildcardMatch('), '必须有非回溯 glob 匹配器');
  assert.ok(src.includes("if (p[j - 1] === '*')"), 'glob 只把 * 当通配符');
  const { grepTool } = await import(pathToFileURL(path.join(APP, 'src/harness/doctor/doctor-tools.js')).href);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-filter-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'xab.js'), 'needle\n');
  try {
    const r = grepTool({ appRoot: root, dataRoot: path.join(root, 'data') }, {
      kind: 'code', pattern: 'needle', filter: 'a?b.js'
    });
    assert.ok(!r.isError, String(r.content));
    // Windows 文件名不能含 ?；若 ? 被当成量词，a?b.js 会匹配 xab.js。
    assert.doesNotMatch(String(r.content), /xab\.js/, '? 必须是字面量，不能当量词');
    assert.match(String(r.content), /没有匹配/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P3 tailLog 按字节截断（中文不会突破上限）', () => {
  const src = read('src/harness/doctor/doctor-tools.js');
  const block = slice(src, 'const headInfo =', 'return { content: headInfo');
  assert.ok(block.includes('Buffer.from(tail'), '必须按字节计算，不能按 UTF-16 码元 slice');
  assert.ok(block.includes('subarray'), '必须用 Buffer.subarray 按字节截断');
});

test('P2 module-import allocateDir 冲突耗尽不再覆盖已存在目录', () => {
  const src = read('src/module-import.js');
  const fn = slice(src, 'function allocateDir(', '/**\n * 按内容判断');
  assert.ok(fn.includes('n++'), '必须递增直到找到未占用目录');
  assert.ok(!/n <= 100/.test(fn), '不能再有 100 次上限后返回未检查候选的逻辑');
  // 实测同等逻辑：101 个已占用目录时应返回 mod_101
  const fsx = fs;
  const tmp = fsx.mkdtempSync(path.join(os.tmpdir(), 'qa-alloc-'));
  try {
    for (let i = 0; i <= 100; i++) fsx.mkdirSync(path.join(tmp, i === 0 ? 'mod' : `mod_${i}`));
    let name = 'mod';
    for (let n = 1; fsx.existsSync(path.join(tmp, name)); n++) name = `mod_${n}`;
    assert.equal(name, 'mod_101');
    assert.ok(!fsx.existsSync(path.join(tmp, name)), '返回的目录名必须未被占用');
  } finally { fsx.rmSync(tmp, { recursive: true, force: true }); }
});

test('P2 plugin-usage 的 pluginCalls 排除核心工具', () => {
  const src = read('src/plugin-usage.js');
  const line = src.split('\n').find((l) => l.trim().startsWith('pluginCalls:'));
  assert.ok(line.includes("p.id !== '(core)'"),
    `pluginCalls 必须与同对象其他 plugin* 字段一样排除核心：${line}`);
});

test('P2 crossturn 时钟回拨：三处 TTL 判定都换成安全函数', () => {
  const src = read('plugins/mem-layered/lib/crossturn.js');
  assert.ok(src.includes('function elapsedSafe('), '必须定义时钟回拨安全的时间差函数');
  assert.ok(src.includes('elapsedSafe(raw.at, Date.now()) > this.#ttlMs()'), 'load 必须用时钟回拨安全判定');
  assert.ok(src.includes('elapsedSafe(raw.at, now) > ttl'), 'sweep 必须用时钟回拨安全判定');
  assert.ok(src.includes('elapsedSafe(raw.at, now) <= ttl'), 'stats 必须用时钟回拨安全判定');
  // 安全函数的语义：未来时间戳返回 Infinity（视为已过期），正常时间返回差值
  const elapsedSafe = (at, now) => {
    const t = Number(at), n = Number(now), d = n - t;
    return Number.isFinite(t) && Number.isFinite(n) && Number.isFinite(d) && d >= 0 ? d : Infinity;
  };
  const now = Date.now();
  assert.equal(elapsedSafe(now + 3600000, now), Infinity, '未来时间戳必须视为已过期');
  assert.equal(elapsedSafe(now - 1000, now), 1000, '正常时间返回真实差值');
});

test('P3 cards 缺省 chatKey 不再跨群串味', async () => {
  const mod = await import(pathToFileURL(path.join(APP, 'plugins/mem-layered/lib/cards.js')).href);
  const Klass = mod.Cards;
  assert.ok(Klass, '应导出 Cards');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-cards-'));
  try {
    const cards = new Klass(tmp, () => ({ semanticCards: true }));
    cards.ingest('group_A', [{ text: '下周一起去吃火锅', who: '某人', ts: Date.now() }]);
    // 缺省 chatKey：只应命中全局卡，不该命中 group_A 的卡（隔离生效）
    const r = cards.match('吃火锅', { chatKey: null, scope: 'chat' });
    assert.equal(r.length, 0, '缺省 chatKey 不应命中其他会话的卡');
    // 传 group_A 应能命中
    const r2 = cards.match('吃火锅', { chatKey: 'group_A', scope: 'chat' });
    assert.ok(r2.length >= 1, '传正确 chatKey 应命中该会话的卡');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('P2 probeDuration：ffprobe 返回 N/A 时走 ffmpeg 兜底', () => {
  const src = read('src/wallpaper/lib/loop.js');
  const block = slice(src, 'export async function probeDuration', '/** 抓一帧');
  assert.ok(block.includes('Number.isFinite(n) && n > 0'), 'ffprobe 结果必须是有效正数才直接返回');
  assert.ok(block.includes('落到 ffmpeg 兜底'), '必须有失败兜底路径');
  // 时长守卫必须覆盖 2*fadeSec
  const guard = slice(src, 'const minDuration = Math.max', 'const tailStart');
  assert.ok(guard.includes('2 * fadeSec'), '守卫必须覆盖 mainLen=duration-2*fadeSec>0 的真实约束');
});

test('P3 forge-tools readFileTool 补齐 draftId 校验', () => {
  const src = read('src/harness/forge/forge-tools.js');
  const fn = slice(src, 'export function readFileTool', 'const lines = text.split');
  assert.ok(fn.includes("if (!draftId) return { content: '缺少 draft_id'"),
    'readFileTool 必须与 write/list/delete 一样校验 draftId');
});
