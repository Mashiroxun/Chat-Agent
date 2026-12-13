// 2026-12-04：会话 usage 里没进 message.raw 的用量（nudge 判官调用 / retriedUsage）
// 以前在按天对账时变成 `(已归档会话)` 的 0 价行；现在按会话 model/vendor 补成正常行。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-usage-residual-'));
process.env.QQ_AGENT_DATA_DIR = tmp;
const { buildUsageStats } = await import('../src/usage-stats.js');

after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

test('nudge 判官的额外 usage 不再变成 0 价的「已归档会话」', async () => {
  const now = Date.now();
  fs.mkdirSync(path.join(tmp, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'sessions', 's1.json'), JSON.stringify({
    id: 's1',
    chatKey: 'group:1',
    startedAt: now,
    endedAt: now,
    model: 'deepseek-chat',
    vendor: 'deepseek',
    // 主调用 1000/100 在 messages.raw 里；判官又花了 100 prompt，只进 s.usage
    usage: { calls: 2, promptTokens: 1100, completionTokens: 100, totalTokens: 1200, cachedTokens: 0 },
    messages: [{
      raw: {
        model: 'deepseek-chat',
        created: Math.floor(now / 1000),
        usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 }
      }
    }]
  }), 'utf8');

  const r = await buildUsageStats({ range: 'today' });
  assert.equal(r.totals.totalTokens, 1200, '两笔用量都要算进总量');
  const models = (r.models || []).map((m) => String(m.key || m.model || ''));
  assert.equal(models.some((m) => m.includes('已归档会话')), false, '不应再有 0 价归档行');
  assert.equal(models.some((m) => m.includes('deepseek-chat')), true, '补出的行应归到会话模型');
});
