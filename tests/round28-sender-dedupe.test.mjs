// 2026-11-23 回归：发送超时（结果不确定）后重试不能重复发同一条。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-sender-dedupe-'));
process.env.QQ_AGENT_DATA_DIR = TMP;

const { SendQueue } = await import('../src/sender.js');
const { updateConfig } = await import('../src/config.js');

updateConfig({
  allowAllWhenEmpty: true,
  send: { dedupeWindowMs: 60000, maxPerMinute: 100, maxPerHour: 1000 }
});

test('发送超时后重试：第二次同文直接去重，不再打协议端', async () => {
  let calls = 0;
  const q = new SendQueue({
    onebot: {
      sendText: async () => {
        calls += 1;
        if (calls === 1) throw new Error('OneBot send_group_msg 超时（90 秒未完成）');
        return { message_id: 'm2' };
      }
    },
    store: { appendSelf: () => {} }
  });

  await assert.rejects(() => q.sendTextBatch('group:900', ['同一句话']), /超时/);
  const second = await q.sendTextBatch('group:900', ['同一句话']);
  assert.equal(calls, 1, '超时后已经占住去重窗口，重试不应再次请求协议端');
  assert.equal(second.sent.length, 1);
  assert.equal(second.sent[0].deduped, true);
});

test('确定性失败（被拒绝）不占去重窗口，补救仍可发送', async () => {
  let calls = 0;
  const q = new SendQueue({
    onebot: {
      sendText: async () => {
        calls += 1;
        if (calls === 1) throw new Error('OneBot send_group_msg HTTP 400：消息被拒绝');
        return { message_id: 'm3' };
      }
    },
    store: { appendSelf: () => {} }
  });

  await assert.rejects(() => q.sendTextBatch('group:901', ['补救一句']));
  const second = await q.sendTextBatch('group:901', ['补救一句']);
  assert.equal(calls, 2, '明确失败不应记入去重窗口');
  assert.notEqual(second.sent[0].deduped, true);
});

test('协议端没连上（ECONNREFUSED）不占去重窗口，恢复后能补发', async () => {
  let calls = 0;
  const q = new SendQueue({
    onebot: {
      sendText: async () => {
        calls += 1;
        if (calls === 1) throw new Error('OneBot send_group_msg 请求失败：[ECONNREFUSED] connect ECONNREFUSED 127.0.0.1:3000');
        return { message_id: 'm4' };
      }
    },
    store: { appendSelf: () => {} }
  });

  await assert.rejects(() => q.sendTextBatch('group:902', ['离线期间的话']));
  const second = await q.sendTextBatch('group:902', ['离线期间的话']);
  assert.equal(calls, 2, 'ECONNREFUSED 是明确未送达，不能被去重挡掉');
  assert.notEqual(second.sent[0].deduped, true);
});
