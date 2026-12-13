// 2026-12-05 回归：首次 buildUsageStats 不能把启动期刚预热好的会话档案清掉重扫。
// 旧实现 `lastPriceSig === null` 时也走 resetUsageStatsCache()，于是
// collectUsageRows 刚解析完的 usageArchive / usageRowsCache 被整份丢弃，第一次
// 点用量页又从零读一遍所有会话 —— 冷启动卡顿的直接原因之一。
import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-usage-first-'));
process.env.QQ_AGENT_DATA_DIR = TMP;
fs.mkdirSync(path.join(TMP, 'sessions'), { recursive: true });

const { collectUsageRows, buildUsageStats, resetUsageStatsCache } = await import('../src/usage-stats.js');

after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

const NOW = Date.now();
fs.writeFileSync(path.join(TMP, 'sessions', 'sess_first.json'), JSON.stringify({
  id: 'sess_first',
  chatKey: 'group:700',
  model: 'test-model',
  vendor: '',
  startedAt: NOW - 60_000,
  usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12, cachedTokens: 0, calls: 1 },
  webSearchCount: 0,
  messages: [{ raw: { usage: { prompt_tokens: 10, completion_tokens: 2 }, created: Math.floor(NOW / 1000), model: 'test-model' } }]
}), 'utf8');

test('首次 buildUsageStats 复用 collectUsageRows 的档案，不再重读会话文件', async () => {
  resetUsageStatsCache();
  await collectUsageRows({ range: '7' });

  const orig = fs.readFileSync;
  let sessionReads = 0;
  mock.method(fs, 'readFileSync', (p, ...args) => {
    if (String(p).includes(path.join(TMP, 'sessions'))) sessionReads += 1;
    return orig.call(fs, p, ...args);
  });
  try {
    const stats = await buildUsageStats({ range: '7' });
    assert.ok(stats?.totals, '应返回统计结果');
    assert.equal(sessionReads, 0, `首次统计不应重读会话文件（实际 ${sessionReads} 次）`);
  } finally {
    mock.restoreAll();
  }
});

test('并发 collectUsageRows 共享同一趟档案解析，不重复读会话文件', async () => {
  resetUsageStatsCache();
  const orig = fs.readFileSync;
  let sessionReads = 0;
  mock.method(fs, 'readFileSync', (p, ...args) => {
    if (String(p).includes(path.join(TMP, 'sessions'))) sessionReads += 1;
    return orig.call(fs, p, ...args);
  });
  try {
    await Promise.all([
      collectUsageRows({ range: '7' }),
      collectUsageRows({ range: '7' })
    ]);
    assert.equal(sessionReads, 1, `同一份档案只应解析一次（实际 ${sessionReads} 次）`);
  } finally {
    mock.restoreAll();
  }
});
