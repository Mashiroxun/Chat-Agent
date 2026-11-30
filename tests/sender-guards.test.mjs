// 回归测试：发送队列的硬闸（2026-11-18）
//   · 白名单外的会话直接拒绝
//   · 窗口期内的重复文本被去重（防模型重复调用/超时重试刷屏）
//   · 每分钟上限生效（第 3 条应失败，前两条成功）
//   · 空正文不发
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-agent-sender-'));
process.env.QQ_AGENT_DATA_DIR = tmp;

const { SendQueue } = await import('../src/sender.js');
const { updateConfig } = await import('../src/config.js');

after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

function make({ allowGroups = ['900001'], maxPerMinute = 60, dedupeWindowMs = 8000 } = {}) {
  updateConfig(() => ({
    allow: { groups: allowGroups, private: [] },
    allowAllWhenEmpty: false,
    send: { minGapMs: 0, maxGapMs: 0, byLengthMs: 0, maxPerMinute, maxPerHour: 9999, hardSplitAt: 4000, dedupeWindowMs },
    skills: {},
    extensions: { hotReload: false }
  }));
  const sentTexts = [];
  const onebot = {
    async sendText(kind, id, text) { sentTexts.push(text); return { message_id: sentTexts.length }; },
    async sendImage() { return { message_id: 0 }; }
  };
  const store = { appendSelf() {} };
  const q = new SendQueue({ onebot, store });
  return { q, sentTexts };
}

test('白名单外的会话：拒绝发送', async () => {
  const { q } = make({ allowGroups: ['900001'] });
  await assert.rejects(() => q.sendTextBatch('group:123456', ['hi']), /白名单|不允许|未授权/);
});

test('窗口期内重复文本：只真正发一次，第二条标记 deduped', async () => {
  const { q, sentTexts } = make({ dedupeWindowMs: 8000 });
  const r = await q.sendTextBatch('group:900001', ['同一句话', '同一句话']);
  assert.equal(sentTexts.length, 1, `只应发出一次，实际 ${sentTexts.length}`);
  const deduped = r.sent.filter((x) => x.deduped);
  assert.equal(deduped.length, 1, '第二条应被标记 deduped');
});

test('每分钟上限：第 3 条失败，前两条成功', async () => {
  const { q, sentTexts } = make({ maxPerMinute: 2, dedupeWindowMs: 0 });
  const r = await q.sendTextBatch('group:900001', ['一', '二', '三']);
  assert.equal(sentTexts.length, 2, `只应发出 2 条，实际 ${sentTexts.length}`);
  assert.equal(r.failed.length, 1, '应有一条失败');
  assert.match(String(r.failed[0].error), /频率|上限/);
  assert.equal(r.failed[0].index, 2, '失败的是第 3 条');
});

test('空正文：直接抛错，不发', async () => {
  const { q, sentTexts } = make();
  await assert.rejects(() => q.sendTextBatch('group:900001', ['   ']), /内容为空/);
  assert.equal(sentTexts.length, 0);
});
