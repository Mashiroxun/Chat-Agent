// 2026-12-06 回归：插件用量必须计入重试归档的 usage 与 toolCallCounts。
//
// 旧版 collectToolUsage 只读 s.usage + s.messages；手动/自动重试会把旧用量
// 移进 retriedUsage、清空 messages，于是插件页把 5 次调用显示成 1 次。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-plugin-usage-retry-'));
process.env.QQ_AGENT_DATA_DIR = TMP;
fs.mkdirSync(path.join(TMP, 'sessions'), { recursive: true });

const now = Date.now();
function writeSession(id, extra) {
  fs.writeFileSync(path.join(TMP, 'sessions', `${id}.json`), JSON.stringify({
    id,
    chatKey: 'group:1',
    startedAt: now - 60_000,
    endedAt: now - 1_000,
    model: 'test-model',
    ...extra,
  }), 'utf8');
}

writeSession('sess_retry', {
  usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12, cachedTokens: 0, calls: 1 },
  retriedUsage: { promptTokens: 40, completionTokens: 8, totalTokens: 48, cachedTokens: 0, calls: 4 },
  toolCallCounts: { foo: 3 },
  messages: [],
});
writeSession('sess_normal', {
  usage: { promptTokens: 20, completionTokens: 4, totalTokens: 24, cachedTokens: 2, calls: 2 },
  messages: [
    { toolCall: { name: 'bar', result: 'ok', isError: false } },
    { toolCall: { name: 'bar', result: 'bad', isError: true } },
  ],
});

const { collectToolUsage, collectToolUsageAsync } = await import('../src/plugin-usage.js');

after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

function assertTotals(r) {
  assert.equal(r.sessions, 2);
  assert.equal(r.llmCalls, 7, '1+4 重试 + 2 正常');
  assert.equal(r.promptTokens, 70, '10+40+20');
  assert.equal(r.cachedTokens, 2);
  assert.equal(r.calls, 5, 'foo×3 + bar×2');
  assert.equal(r.tools.get('foo')?.calls, 3, '累计工具计数不能丢');
  assert.equal(r.tools.get('bar')?.calls, 2);
  assert.equal(r.tools.get('bar')?.errors, 1);
  assert.equal(r.tools.get('bar')?.resultChars, 5, "'ok' + 'bad'");
}

test('同步统计：retriedUsage / toolCallCounts 都计入', () => {
  assertTotals(collectToolUsage({ since: 0 }));
});

test('异步统计：与同步口径一致', async () => {
  assertTotals(await collectToolUsageAsync({ since: 0 }));
});
