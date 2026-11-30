// 回归测试：数据导入的往返（2026-11-18）
//   · 合并导入后消息变多、统计相加
//   · 同一个包再导入一次：统计不再翻倍（_imports 指纹去重）
//   · 回滚把消息与统计都还原
//   · 备份 id 非法 / 目标越界一律拒绝
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-agent-migrate-'));
const DATA = path.join(tmp, 'data');
const SRC = path.join(tmp, 'src');

process.env.QQ_AGENT_DATA_DIR = DATA;
fs.mkdirSync(path.join(DATA, 'messages'), { recursive: true });
fs.mkdirSync(path.join(SRC, 'messages'), { recursive: true });

const { applyImport, rollbackImport, listBackups } = await import('../src/migrate.js');

after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const KEY = 'group:88';

function chat(id, text, mid) {
  return { id, mid, ts: 1700000000000 + mid, senderId: String(mid), senderName: `U${mid}`, text, self: false, read: true, media: [] };
}

function seed() {
  fs.writeFileSync(path.join(DATA, 'messages', 'group_88.json'), JSON.stringify({
    chatKey: KEY, nextLocalId: 2, messages: [chat(1, '本机原有', 90)]
  }), 'utf8');
  fs.writeFileSync(path.join(SRC, 'messages', 'group_88.json'), JSON.stringify({
    chatKey: KEY, nextLocalId: 4, messages: [chat(1, '外来一', 91), chat(2, '外来二', 92), chat(3, '外来三', 93)]
  }), 'utf8');
  fs.writeFileSync(path.join(DATA, 'telemetry-totals.json'), JSON.stringify({
    calls: 1, promptTokens: 10, completionTokens: 5, totalTokens: 15, toolCounts: { a: 1 }
  }), 'utf8');
  fs.writeFileSync(path.join(SRC, 'telemetry-totals.json'), JSON.stringify({
    calls: 5, promptTokens: 100, completionTokens: 50, totalTokens: 150, toolCounts: { a: 2, b: 1 }
  }), 'utf8');
}

const selection = {
  messages: { chatKeys: [KEY], strategy: 'merge' },
  stats: { telemetryTotals: true }
};

const readChat = () => JSON.parse(fs.readFileSync(path.join(DATA, 'messages', 'group_88.json'), 'utf8'));
const readTotals = () => JSON.parse(fs.readFileSync(path.join(DATA, 'telemetry-totals.json'), 'utf8'));

test('合并导入：消息变多、统计相加', async () => {
  seed();
  const r = await applyImport(SRC, selection, {});
  assert.equal(r.ok, true, JSON.stringify(r.messages || r.error));
  assert.equal(readChat().messages.length, 4, '1 条原有 + 3 条外来');
  const t = readTotals();
  assert.equal(t.calls, 6, '1 + 5');
  assert.equal(t.totalTokens, 165, '15 + 150');
  assert.equal(t.toolCounts.a, 3, '1 + 2');
});

test('同一个包再导入一次：统计不再翻倍（幂等）', async () => {
  const r = await applyImport(SRC, selection, {});
  assert.equal(r.ok, true);
  assert.equal(readTotals().calls, 6, '重复导入必须跳过，不能变 11');
  assert.equal(readTotals().totalTokens, 165);
});

test('回滚：消息与统计都还原', async () => {
  // 换一次干净的往返：清掉上一轮留下的备份，重新 seed 后只导入一次，
  // 这样"最新一份备份"就是这次导入前的快照。
  fs.rmSync(path.join(DATA, 'import-backups'), { recursive: true, force: true });
  seed();
  const imp = await applyImport(SRC, selection, {});
  assert.equal(imp.ok, true);
  assert.equal(readChat().messages.length, 4);

  const backups = listBackups();
  assert.equal(backups.length, 1, '本轮应只有一份备份');
  const latest = backups[0].id || backups[0].dir || backups[0];
  const r = await rollbackImport(latest, {});
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(readChat().messages.length, 1, '回滚到导入前的 1 条');
  assert.equal(readTotals().calls, 1);
});

test('2026-11-25 P1：回滚保留导入后真实产生的新消息，只剔除导入内容', async () => {
  fs.rmSync(path.join(DATA, 'import-backups'), { recursive: true, force: true });
  seed();
  const imp = await applyImport(SRC, selection, {});
  assert.equal(imp.ok, true);
  assert.equal(readChat().messages.length, 4);
  // 模拟"导入后该会话继续收发"：追加一条真实新消息（mid 94，不在导入源里）。
  {
    const c = readChat();
    c.messages.push(chat(4, '导入后真实新消息', 94));
    c.nextLocalId = 5;
    fs.writeFileSync(path.join(DATA, 'messages', 'group_88.json'), JSON.stringify(c), 'utf8');
  }
  const backups = listBackups();
  const latest = backups[0].id || backups[0].dir || backups[0];
  const r = await rollbackImport(latest, {});
  assert.equal(r.ok, true, JSON.stringify(r));
  const after = readChat().messages;
  assert.equal(after.length, 2, '原有 1 条 + 导入后真实新消息 1 条；导入的 3 条被剔除');
  const mids = after.map((m) => String(m.mid));
  assert.ok(mids.includes('90'), '原有消息保留');
  assert.ok(mids.includes('94'), '导入后真实新消息必须保留（P1：不得被回滚抹掉）');
  assert.ok(!mids.includes('91') && !mids.includes('92') && !mids.includes('93'), '导入内容全部剔除');
});

test('2026-11-25 复审：老格式 manifest（无 importedMids）回滚仍整份还原', async () => {
  fs.rmSync(path.join(DATA, 'import-backups'), { recursive: true, force: true });
  seed();
  const imp = await applyImport(SRC, selection, {});
  assert.equal(imp.ok, true);
  assert.equal(readChat().messages.length, 4);
  const backups = listBackups();
  const latest = backups[0].id || backups[0].dir || backups[0];
  // 模拟本轮之前创建的备份：抹掉 action 里的 importedMids 字段。
  const mfPath = path.join(DATA, 'import-backups', latest, 'manifest.json');
  const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
  for (const a of mf.actions) delete a.importedMids;
  fs.writeFileSync(mfPath, JSON.stringify(mf), 'utf8');
  const r = await rollbackImport(latest, {});
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(readChat().messages.length, 1, '老 manifest 走整份还原：回到导入前 1 条，不能把导入内容留下');
  assert.equal(readChat().messages[0].mid, 90);
});

test('2026-11-28：回滚记忆只剔除导入内容，保留导入后新写的印象', async () => {
  fs.rmSync(path.join(DATA, 'import-backups'), { recursive: true, force: true });
  const memDir = path.join(DATA, 'memory', 'group_88');
  const srcMemDir = path.join(SRC, 'memory', 'group_88');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(srcMemDir, { recursive: true });
  const member = (contents) => ({
    userId: '10001', name: '小明',
    impressions: contents.map((c, i) => ({ content: c, createdAt: 100 + i })),
    updatedAt: 1, lastConsolidatedAt: 0
  });
  const memberFile = path.join(memDir, '10001.json');
  fs.writeFileSync(memberFile, JSON.stringify(member(['原有印象'])), 'utf8');
  fs.writeFileSync(path.join(srcMemDir, '10001.json'), JSON.stringify(member(['导入A', '导入B'])), 'utf8');

  const imp = await applyImport(SRC, { memory: true }, {});
  assert.equal(imp.ok, true, JSON.stringify(imp));
  assert.equal(JSON.parse(fs.readFileSync(memberFile, 'utf8')).impressions.length, 3);

  // 导入后用户/机器人又写了一条新印象
  {
    const cur = JSON.parse(fs.readFileSync(memberFile, 'utf8'));
    cur.impressions.push({ content: '导入后新增', createdAt: 999 });
    fs.writeFileSync(memberFile, JSON.stringify(cur), 'utf8');
  }

  const backups = listBackups();
  const latest = backups[0].id || backups[0].dir || backups[0];
  const r = await rollbackImport(latest, {});
  assert.equal(r.ok, true, JSON.stringify(r));
  const after = JSON.parse(fs.readFileSync(memberFile, 'utf8')).impressions.map((e) => e.content);
  assert.ok(after.includes('原有印象'), '导入前就有 的印象保留');
  assert.ok(after.includes('导入后新增'), '导入后新增的印象必须保留');
  assert.ok(!after.includes('导入A') && !after.includes('导入B'), '导入内容被剔除');
});

test('2026-11-28：导入没动过的记忆文件，回滚也不能整份还原', async () => {
  fs.rmSync(path.join(DATA, 'import-backups'), { recursive: true, force: true });
  const memDir = path.join(DATA, 'memory', 'group_88');
  const srcMemDir = path.join(SRC, 'memory', 'group_88');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(srcMemDir, { recursive: true });
  const member = (contents) => ({
    userId: '10001', name: '小明',
    impressions: contents.map((c, i) => ({ content: c, createdAt: 100 + i })),
    updatedAt: 1, lastConsolidatedAt: 0
  });
  const memberFile = path.join(memDir, '10001.json');
  // 源与目标完全相同 → 导入不新增任何印象
  fs.writeFileSync(memberFile, JSON.stringify(member(['共同印象'])), 'utf8');
  fs.writeFileSync(path.join(srcMemDir, '10001.json'), JSON.stringify(member(['共同印象'])), 'utf8');

  const imp = await applyImport(SRC, { memory: true }, {});
  assert.equal(imp.ok, true, JSON.stringify(imp));

  // 导入后用户又写了一条
  {
    const cur = JSON.parse(fs.readFileSync(memberFile, 'utf8'));
    cur.impressions.push({ content: '导入后新增', createdAt: 999 });
    fs.writeFileSync(memberFile, JSON.stringify(cur), 'utf8');
  }

  const backups = listBackups();
  const latest = backups[0].id || backups[0].dir || backups[0];
  const r = await rollbackImport(latest, {});
  assert.equal(r.ok, true, JSON.stringify(r));
  const after = JSON.parse(fs.readFileSync(memberFile, 'utf8')).impressions.map((e) => e.content);
  assert.ok(after.includes('共同印象'));
  assert.ok(after.includes('导入后新增'), '导入没动过这个文件，回滚不能把之后的新印象抹掉');
});

test('非法备份 id 直接拒绝（路径穿越）', async () => {
  for (const bad of ['../../etc', '..', '2026-11-18', '']) {
    const r = await rollbackImport(bad, {});
    assert.equal(r.ok, false, `应拒绝：${bad}`);
  }
});
