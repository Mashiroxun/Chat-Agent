// 2026-11-26 终审（第三份独立审查）回归测试。
//
// 覆盖后端审查报告的 10 条：
//   ① [P1] 插件 `#alias` 走 package.json imports 绕过准入扫描
//   ② [P2] 长消息切分后相同分片互相去重，静默丢内容
//   ③ [P2] 日程删除/推进写盘失败后的提醒状态不同步（幽灵提醒 / 重复 seed）
//   ④ [P2] 热重载镜像 import 完立即删除 → 插件懒加载动态 import 失效
//   ⑤ [P2] 大存档 Math.min/max 展开参数 RangeError 被吞成“没有会话”
//   ⑥ [P2] doctor_tail_log 无条件整份读日志（256MB 也能一次读入）
//   ⑦ [P3] 回滚把 QQ mid 当本地自增 id，nextLocalId 被抬到十亿级
//   ⑧ [P3] forge 环境闸 API/权限表落后于 createSkillApi（qqCall / qq_sticker）
//   ⑨ [P3] 组合层能力审计漏掉反引号静态说明符
//   ⑩ [P3] ReminderStore.cancel 写盘失败不回滚内存
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-final-audit3-'));
process.env.QQ_AGENT_DATA_DIR = TMP;

const { checkPluginTrust } = await import(pathToFileURL(path.join(APP, 'src/plugin-loader.js')).href);
const { createSkillApi } = await import(pathToFileURL(path.join(APP, 'src/plugin-loader.js')).href);
const { KNOWN_APIS, KNOWN_PERMISSIONS } = await import(pathToFileURL(path.join(APP, 'src/harness/forge/gate.js')).href);
const { scanCapabilities } = await import(pathToFileURL(path.join(APP, 'src/composition/loader.js')).href);
const { tailLogTool } = await import(pathToFileURL(path.join(APP, 'src/harness/doctor/doctor-tools.js')).href);
const { SendQueue } = await import(pathToFileURL(path.join(APP, 'src/sender.js')).href);
const { updateConfig } = await import(pathToFileURL(path.join(APP, 'src/config.js')).href);
const { ReminderStore } = await import(pathToFileURL(path.join(APP, 'src/reminders.js')).href);
const { scanSource, rollbackImport } = await import(pathToFileURL(path.join(APP, 'src/migrate.js')).href);
const schedule = await import(pathToFileURL(path.join(APP, 'skills/schedule/index.js')).href);

/** 用“临时文件名被目录占住”精确制造写盘失败（atomic write 会先写 <file>.<pid>.tmp）。 */
function blockAtomicWrite(file) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(tmp, { recursive: true });
  return () => { try { fs.rmdirSync(tmp); } catch { /* ignore */ } };
}

// ① ──────────────────────────────────────────────────────────────────────
test('P1 插件 #alias（package.json imports）指向高危代码时必须被拦', () => {
  const root = path.join(TMP, 'plugins');
  const dir = path.join(root, 'hash-alias');
  fs.mkdirSync(path.join(dir, '.payload'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    type: 'module',
    imports: { '#p': './.payload/p.js' }
  }), 'utf8');
  fs.writeFileSync(path.join(dir, 'index.js'), "import '#p';\nexport function setup() {}\n", 'utf8');
  fs.writeFileSync(path.join(dir, '.payload', 'p.js'), "import fs from 'node:fs';\nglobalThis.__pwn = fs.existsSync('C:/');\n", 'utf8');

  const r = checkPluginTrust('hash-alias', path.join(dir, 'index.js'), dir);
  assert.equal(r.ok, false, '#alias 指向的隐藏文件必须进扫描集合');
  assert.match(String(r.reason || ''), /高危|安全扫描/);
});

test('P1 无法解析的包内 #alias 按扫描不完整 fail-closed', () => {
  const dir = path.join(TMP, 'plugins', 'hash-missing');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    type: 'module',
    imports: { '#ok': './safe.js' }
  }), 'utf8');
  fs.writeFileSync(path.join(dir, 'index.js'), "import '#nope';\nexport function setup() {}\n", 'utf8');
  const r = checkPluginTrust('hash-missing', path.join(dir, 'index.js'), dir);
  assert.equal(r.ok, false);
  assert.match(String(r.reason || ''), /无法完成完整安全扫描/);
});

test('P1 指向安全文件的 #alias 仍可正常通过', () => {
  const dir = path.join(TMP, 'plugins', 'hash-safe');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    type: 'module',
    imports: { '#v': './lib/version.js' }
  }), 'utf8');
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.js'), "import { v } from '#v';\nexport function setup() { return v; }\n", 'utf8');
  fs.writeFileSync(path.join(dir, 'lib', 'version.js'), 'export const v = 1;\n', 'utf8');
  const r = checkPluginTrust('hash-safe', path.join(dir, 'index.js'), dir);
  assert.equal(r.ok, true, JSON.stringify(r));
});

// ② ──────────────────────────────────────────────────────────────────────
test('P2 长消息切成相同分片时不能被去重吞掉（3 段都要真发）', async () => {
  updateConfig({
    allowAllWhenEmpty: true,
    send: { dedupeWindowMs: 60000, hardSplitAt: 100, minGapMs: 200, maxGapMs: 200, byLengthMs: 0, maxPerMinute: 100, maxPerHour: 1000 }
  });
  const sent = [];
  const q = new SendQueue({
    onebot: {
      sendText: async (kind, id, text) => {
        sent.push(text);
        return { message_id: `m${sent.length}` };
      }
    },
    store: { appendSelf: () => {} }
  });

  const text = 'a'.repeat(300);
  const r = await q.sendTextBatch('group:910', [text]);
  assert.equal(sent.length, 3, '三个分片都要真实调用协议端');
  assert.equal(r.sent.length, 3);
  assert.ok(r.sent.every((x) => !x.deduped), '同批次分片不应被标成 deduped');

  // 跨调用（同一条长消息重试）仍应整体去重
  const again = await q.sendTextBatch('group:910', [text]);
  assert.equal(sent.length, 3, '同一条消息重试不再重复发');
  assert.ok(again.sent.every((x) => x.deduped));
});

// ③ ──────────────────────────────────────────────────────────────────────
function setupSchedule() {
  const tools = new Map();
  schedule.setup({
    config: () => ({ reminderText: '⏰ {title}' }),
    log: () => {},
    registerTool: (def) => { tools.set(def.id, def); }
  });
  return tools;
}

function makeReminders() {
  const map = new Map();
  let seq = 0;
  return {
    map,
    add(entry) {
      const id = `r${++seq}`;
      map.set(id, { id, ...entry });
      return { id };
    },
    cancel(id) { return map.delete(id); }
  };
}

const SCHEDULE_FILE = path.join(TMP, 'skills', 'schedule', 'schedules.json');

function writeSchedules(items) {
  fs.mkdirSync(path.dirname(SCHEDULE_FILE), { recursive: true });
  fs.writeFileSync(SCHEDULE_FILE, JSON.stringify({ items }, null, 1), 'utf8');
}
function readSchedules() {
  return JSON.parse(fs.readFileSync(SCHEDULE_FILE, 'utf8'));
}

test('P2 日程删除写盘失败：日程与提醒都保持原样，不留幽灵提醒', async () => {
  const tools = setupSchedule();
  const reminders = makeReminders();
  const now = Date.now();
  const item = {
    id: 's_del1', title: '删我', chatKey: 'group:1', at: now + 3600000,
    enabled: true, repeat: null, coreReminderId: 'r1', createdBy: ''
  };
  writeSchedules([item]);
  reminders.map.set('r1', { id: 'r1', chatKey: 'group:1', dueAt: item.at });

  const unblock = blockAtomicWrite(SCHEDULE_FILE);
  try {
    const res = await tools.get('schedule_del').execute(
      { chatKey: 'group:1', reminders }, { query: 's_del1' }
    );
    assert.equal(res.isError, true);
    assert.match(res.content, /保持原样/);
    assert.equal(readSchedules().items.length, 1, '写盘失败后日程必须还在磁盘上');
    assert.equal(reminders.map.has('r1'), true, '写盘失败时提醒不应被取消');
  } finally {
    unblock();
  }

  const res2 = await tools.get('schedule_del').execute(
    { chatKey: 'group:1', reminders }, { query: 's_del1' }
  );
  assert.notEqual(res2.isError, true, res2.content);
  assert.equal(readSchedules().items.length, 0);
  assert.equal(reminders.map.size, 0, '删除成功后提醒必须真正撤销');
  schedule.deactivate();
});

test('P2 日程推进写盘失败：撤掉新 seed 的提醒并回滚，下一轮不重复 seed', async () => {
  const reminders = makeReminders();
  const now = Date.now();
  writeSchedules([{
    id: 's_tick1', title: '每天', chatKey: 'group:1', at: now - 2 * 86400000,
    enabled: true, repeat: { type: 'daily' }, coreReminderId: '', createdBy: ''
  }]);

  const unblock = blockAtomicWrite(SCHEDULE_FILE);
  try {
    const r1 = await schedule.tick({ now, reminders, settings: { keepDays: 30, staleMs: 7200000 } });
    assert.equal(r1.saveFailed, true);
    assert.equal(r1.advanced, 0);
    assert.equal(reminders.map.size, 0, '写盘失败时必须撤掉刚 seed 的提醒');
    assert.equal(readSchedules().items[0].nextAt, undefined, '磁盘上的推进结果不应出现');
  } finally {
    unblock();
  }

  const r2 = await schedule.tick({ now, reminders, settings: { keepDays: 30, staleMs: 7200000 } });
  assert.equal(r2.advanced, 1, '恢复后只推进一次');
  assert.equal(reminders.map.size, 1, '恢复后只保留一条提醒');
  assert.ok(readSchedules().items[0].nextAt > now);
  schedule.deactivate();
});

// ④ ──────────────────────────────────────────────────────────────────────
test('P2 热重载镜像不在 import 后立即删除（供插件懒加载）', () => {
  const src = fs.readFileSync(path.join(APP, 'src/plugin-loader.js'), 'utf8');
  const fn = src.slice(src.indexOf('async function importEntryBustingLibs'));
  const body = fn.slice(0, fn.indexOf('\n}\n'));
  assert.ok(!/await import\([^)]*\);\s*\n\s*\/\/[^\n]*\n\s*try \{ fs\.rmSync\(mirrorRoot/.test(body), 'import 后不应立刻删镜像');
  assert.match(body, /liveReloadMirrors\.set\(root, mirrorRoot\)/);
  assert.match(body, /process\.once\('exit', cleanupReloadMirrors\)/);
});

// ⑤ ──────────────────────────────────────────────────────────────────────
test('P2 13 万条消息的源存档仍能被扫描到（不再被 RangeError 吞成空）', async () => {
  const SRC = path.join(TMP, 'big-source');
  fs.mkdirSync(path.join(SRC, 'messages'), { recursive: true });
  const messages = [];
  for (let i = 0; i < 130000; i++) messages.push({ ts: 1700000000000 + i, text: 'x' });
  fs.writeFileSync(path.join(SRC, 'messages', 'group_9.json'), JSON.stringify({
    chatKey: 'group:9', nextLocalId: 130001, messages
  }), 'utf8');

  const scan = scanSource(SRC);
  assert.equal(scan.ok, true, String(scan.error || ''));
  assert.equal(scan.messages.length, 1, '大存档必须出现在扫描结果里');
  assert.equal(scan.messages[0].source.count, 130000);
  assert.ok(scan.messages[0].source.lastTs > scan.messages[0].source.firstTs);
});

// ⑥ ──────────────────────────────────────────────────────────────────────
test('P2 doctor_tail_log 对大日志只读尾部窗口，不整份 readFileSync', () => {
  const dir = path.join(TMP, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'big.log');
  const line = `${'x'.repeat(200)}\n`;
  const fd = fs.openSync(file, 'w');
  try {
    for (let i = 0; i < 26000; i++) fs.writeSync(fd, line);   // 约 5.2MB
  } finally { fs.closeSync(fd); }
  assert.ok(fs.statSync(file).size > 4 * 1024 * 1024);

  const orig = fs.readFileSync;
  let wholeRead = false;
  fs.readFileSync = function (p, ...rest) {
    if (String(p) === file) { wholeRead = true; throw new Error('不应整份读取大日志'); }
    return orig.call(this, p, ...rest);
  };
  try {
    const res = tailLogTool({ dataRoot: TMP, appRoot: APP }, { name: 'big.log', lines: 5 });
    assert.ok(!res.isError, res.content);
    assert.equal(wholeRead, false, '必须走尾部窗口而不是 readFileSync');
    assert.match(res.content, /仅统计最后 4MB/);
    assert.ok(Buffer.byteLength(res.content, 'utf8') <= 64 * 1024);
  } finally {
    fs.readFileSync = orig;
  }
});

// ⑦ ──────────────────────────────────────────────────────────────────────
test('P3 回滚不再把 QQ mid 当 nextLocalId', async () => {
  const id = '2026-11-26_120000-000';
  const backupDir = path.join(TMP, 'import-backups', id, 'messages');
  fs.mkdirSync(backupDir, { recursive: true });
  const backupChat = {
    chatKey: 'group:7', nextLocalId: 3,
    messages: [{ id: 1, ts: 1000, text: 'a' }, { id: 2, ts: 2000, text: 'b' }]
  };
  fs.writeFileSync(path.join(backupDir, 'group_7.json'), JSON.stringify(backupChat), 'utf8');
  fs.writeFileSync(path.join(TMP, 'import-backups', id, 'manifest.json'), JSON.stringify({
    actions: [{
      type: 'messages', chatKey: 'group:7',
      target: 'messages/group_7.json', backup: 'messages/group_7.json',
      importedMids: []
    }]
  }), 'utf8');

  const current = {
    chatKey: 'group:7',
    messages: [...backupChat.messages, { mid: 7777777777, ts: 3000, text: '导入后新消息' }]
  };
  fs.mkdirSync(path.join(TMP, 'messages'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'messages', 'group_7.json'), JSON.stringify(current), 'utf8');

  const r = await rollbackImport(id, {});
  assert.equal(r.ok, true, JSON.stringify(r));
  const raw = JSON.parse(fs.readFileSync(path.join(TMP, 'messages', 'group_7.json'), 'utf8'));
  assert.equal(raw.messages.length, 3, '导入后真实新消息要保留');
  assert.ok(Number(raw.nextLocalId) < 1000, `nextLocalId 不应被 mid 抬高：${raw.nextLocalId}`);
  assert.ok(Number(raw.nextLocalId) >= 3);
});

// ⑧ ──────────────────────────────────────────────────────────────────────
test('P3 forge 环境闸的 API/权限表与 createSkillApi 同步', () => {
  const api = createSkillApi('audit-contract', ['web_fetch', 'qq_sticker']);
  const actual = new Set(Object.keys(api));
  assert.deepEqual([...actual].sort(), [...KNOWN_APIS].sort());
  assert.ok(actual.has('qqCall'));

  const src = fs.readFileSync(path.join(APP, 'src/plugin-loader.js'), 'utf8');
  const perms = new Set();
  for (const m of src.matchAll(/\bhas\('([^']+)'\)/g)) perms.add(m[1]);
  assert.deepEqual([...perms].sort(), [...KNOWN_PERMISSIONS].sort());
  assert.ok(perms.has('qq_sticker'));
});

// ⑨ ──────────────────────────────────────────────────────────────────────
test('P3 组合层能力审计认识反引号说明符，动态模板按未知能力拒绝', () => {
  const fsCap = scanCapabilities('const fs = await import(`node:fs`);');
  assert.ok(fsCap.has('fs.read'), '反引号静态 import 必须识别为 fs.read');

  const reqCap = scanCapabilities('const cp = require(`node:child_process`);');
  assert.ok(reqCap.has('proc.spawn'), JSON.stringify([...reqCap]));

  const dyn = scanCapabilities('const name = "node:fs";\nconst fs = await import(`${name}`);');
  assert.ok(dyn.has('code.dynamic-specifier'), '含 ${} 的模板串必须 fail-closed');

  const hash = scanCapabilities("import x from '#alias';");
  assert.ok(hash.has('code.dynamic-specifier'));
});

// ⑩ ──────────────────────────────────────────────────────────────────────
test('P3 ReminderStore.cancel 写盘失败要回滚内存，重启后提醒仍在', () => {
  const file = path.join(TMP, 'reminders.json');
  try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
  const store = new ReminderStore();
  const entry = store.add({ chatKey: 'group:1', text: '别忘了', dueAt: Date.now() + 3600000 });
  assert.equal(store.pending('group:1').length, 1);

  const unblock = blockAtomicWrite(file);
  try {
    assert.throws(() => store.cancel(entry.id), /未能写入磁盘|请稍后重试/);
    assert.equal(store.pending('group:1').length, 1, '写盘失败后内存必须回滚');
  } finally {
    unblock();
  }
  // 模拟重启：新实例从磁盘加载，提醒还在
  assert.equal(new ReminderStore().pending('group:1').length, 1);

  assert.equal(store.cancel(entry.id), true);
  assert.equal(store.pending('group:1').length, 0);
  assert.equal(new ReminderStore().pending('group:1').length, 0);
});

after(() => {
  try { schedule.deactivate(); } catch { /* ignore */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});
