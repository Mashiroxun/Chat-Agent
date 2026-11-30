// 回归测试：长记忆巩固的水位（2026-11-18 修，P1-1）
//
// 场景：消息 id 被「收紧本地 id」（densify）或导入重排后，state.lastIndexedId 会比
// 现有最大 id 还大 —— 原来 `filter(id > fromId)` 恒空，新消息永远进不了记忆库，
// 日志里只显示 added:0。现在检测到就归零重扫。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-agent-mem-'));
const messagesDir = path.join(tmp, 'messages');
const root = path.join(tmp, 'memory-v3');
fs.mkdirSync(messagesDir, { recursive: true });

const { LayeredStore } = await import('../plugins/mem-layered/lib/store.js');
const { Consolidator } = await import('../plugins/mem-layered/lib/consolidate.js');

after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const KEY = 'group:123';
const settings = () => ({
  consolidateBatchMax: 20000,
  maxSnippetsPerBlock: 120,
  rollupAfterDays: 7,
  storageMaxBlocks: 5000
});

function writeMessages(list) {
  fs.writeFileSync(path.join(messagesDir, 'group_123.json'), JSON.stringify({
    chatKey: KEY,
    nextLocalId: Math.max(...list.map((m) => m.id)) + 1,
    messages: list
  }), 'utf8');
}

function msg(id, text) {
  return {
    id, mid: id, ts: Date.now() - (100 - id) * 1000,
    senderId: String(100 + id), senderName: `群友${id}`,
    text, self: false, read: true, media: []
  };
}

test('水位比现有最大 id 还大（id 被重排）→ 归零重扫，不会永久空洞', () => {
  writeMessages([msg(1, '今天天气不错，出去走了走，顺便买了两杯咖啡。'), msg(2, '晚上一起打游戏吗，我这边随时可以开黑。'), msg(3, '刚吃完饭，有点撑，准备下楼散步消消食。')]);

  const store = new LayeredStore(root, settings);
  store.chatState(KEY).lastIndexedId = 999;   // 模拟 densify 之后的水位
  const c = new Consolidator({ store, messagesDir, settings });

  const r = c.consolidateChat(KEY);
  assert.ok(r, '应该返回结果对象');
  const blocks = store.listBlockIds(KEY);
  assert.ok(blocks.length > 0, `应重建出块，实际 ${blocks.length}`);

  const state = store.chatState(KEY);
  assert.equal(Number(state.lastIndexedId), 3, `水位应归到现有最大 id 3，实际 ${state.lastIndexedId}`);
});

test('正常增量：只巩固新消息，水位随之推进', () => {
  writeMessages([
    msg(1, '今天天气不错，出去走了走，顺便买了两杯咖啡。'),
    msg(2, '晚上一起打游戏吗，我这边随时可以开黑。'),
    msg(3, '刚吃完饭，有点撑，准备下楼散步消消食。'),
    msg(4, '新来的第四条消息，水位应该推进到 4。'),
    msg(5, '第五条，再来一条。')
  ]);
  const store = new LayeredStore(root, settings);
  const c = new Consolidator({ store, messagesDir, settings });

  c.consolidateChat(KEY);
  assert.equal(Number(store.chatState(KEY).lastIndexedId), 5);
});

test('同一批数据重复巩固是幂等的（不会把块越写越乱）', () => {
  const store = new LayeredStore(root, settings);
  const c = new Consolidator({ store, messagesDir, settings });
  const before = store.listBlockIds(KEY).sort();
  c.consolidateChat(KEY);
  const after1 = store.listBlockIds(KEY).sort();
  assert.deepEqual(after1, before, '块集合不应变化');
  assert.equal(Number(store.chatState(KEY).lastIndexedId), 5);
});

test('chatState 接受 safeName 形式的键（group_123 → group:123）', () => {
  const store = new LayeredStore(root, settings);
  const s1 = store.chatState('group:123');
  const s2 = store.chatState('group_123');
  assert.equal(s1, s2, '两种写法必须落到同一份 state，不能各建一份');
});
