// 2026-11-28：状态文件被写坏（空文件 / NUL 填充 / 坏 JSON）时的自愈。
// 实测用户目录里 session-groups.json 与 usage-today.json 都变成了全 NUL：
//   · 花名册会永久只读，左栏慢慢丢群；
//   · usage-today 每次 finish 都读取失败 → 当天用量永远不结算。
// 这里锁住：隔离坏文件 + 从会话索引重建花名册 + 用量按新槽继续记。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-state-heal-'));
process.env.QQ_AGENT_DATA_DIR = TMP;
fs.mkdirSync(path.join(TMP, 'sessions'), { recursive: true });

const REAL_FETCH = globalThis.fetch;
globalThis.fetch = async () => ({ ok: true, status: 200 });

const { SessionRegistry } = await import('../src/sessions.js');

after(() => {
  globalThis.fetch = REAL_FETCH;
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

const corrupt = (file, bytes = 128) => fs.writeFileSync(file, Buffer.alloc(bytes, 0));
const isCorruptCopy = (dir, prefix) => fs.readdirSync(dir).some((f) => f.startsWith(prefix + '.corrupt-'));

test('花名册损坏：隔离后从会话索引重建，不进入永久只读', () => {
  corrupt(path.join(TMP, 'session-groups.json'));
  fs.writeFileSync(path.join(TMP, 'sessions', 'abc.json'), JSON.stringify({
    id: 'abc', chatKey: 'group:123', startedAt: 1000, endedAt: 2000, status: 'done'
  }));
  const reg = new SessionRegistry(0);
  assert.equal(reg.chatDirDegraded, false, '不应退化成永久只读');
  assert.equal(reg.chatDirCorrupt, false);
  assert.equal(reg.chatDir.get('group:123'), 2000, '应从会话索引重建出该群');
  assert.ok(isCorruptCopy(TMP, 'session-groups.json'), '坏文件应留档');
  const rebuilt = JSON.parse(fs.readFileSync(path.join(TMP, 'session-groups.json'), 'utf8'));
  assert.equal(rebuilt['group:123'], 2000);
});

test('usage-today 损坏：隔离后继续结算，不是整天跳过', () => {
  const today = path.join(TMP, 'usage-today.json');
  corrupt(today, 152);
  const reg = new SessionRegistry(0);
  reg.todayUsage('2000-01-01');   // UI 读取路径也应自愈，不必等下一次 finish
  assert.ok(isCorruptCopy(TMP, 'usage-today.json'), '坏文件应留档');
  const s = reg.create({ chatKey: 'group:usage', trigger: 'message', triggerSummary: 'hi' });
  s.usage = { promptTokens: 700, completionTokens: 300, cachedTokens: 0, totalTokens: 1000, calls: 1 };
  reg.finish(s.id, 'done', '');
  assert.ok(isCorruptCopy(TMP, 'usage-today.json'), '坏文件应留档');
  const data = JSON.parse(fs.readFileSync(today, 'utf8'));
  assert.equal(data.totalTokens, 1000, '新槽要记下这次用量');
});
