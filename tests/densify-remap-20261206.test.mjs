// densify 后活会话 trigger 的重映射回归（2026-12-06 复核）。
// 关键不变量：densify 不能原地改 id —— session.trigger 持有的是同一批消息对象的
// 引用，原地改会让它悄悄变成新 id，随后 remapTriggerIds 再映射一次就撞车。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-densify-'));
process.env.QQ_AGENT_DATA_DIR = TMP;

const { ChatStore } = await import(pathToFileURL(path.join(APP, 'src/store.js')).href);

after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

test('densify 不原地改 id：活会话 trigger 经 remap 后与 store 一致', () => {
  const store = new ChatStore(0);
  const ck = 'group:densify-test';
  for (let i = 1; i <= 5; i += 1) {
    store.appendIncoming(ck, { senderId: 'u1', senderName: 'A', text: `m${i}`, messageId: String(i) });
  }
  // 先制造 id 空洞，再触发会话（真实顺序：删消息 → drainUnread → densify）
  store.removeByLocalIds(ck, [2, 4]);
  const trigger = store.peekUnread(ck, 99).slice();   // 与 orchestrator 一样持有对象引用
  assert.deepEqual(trigger.map((m) => m.id), [1, 3, 5]);

  const r = store.densify(ck);
  assert.deepEqual([...r.idMap.entries()], [[1, 1], [3, 2], [5, 3]]);

  // 关键：densify 之后、remap 之前，旧引用必须还是**旧 id**
  // （如果原地改了，这里会变成 1,2,3，随后 remap 会把 3 再映射成 2）
  assert.deepEqual(trigger.map((m) => m.id), [1, 3, 5], 'densify 不得原地修改旧引用');

  // 模拟 sessions.remapTriggerIds 的映射
  const mapped = trigger.map((m) => {
    const nid = r.idMap.get(Number(m?.id));
    return nid === undefined ? m : { ...m, id: nid };
  });
  assert.deepEqual(mapped.map((m) => m.id), [1, 2, 3]);
  assert.deepEqual(store.peekUnread(ck, 99).map((m) => m.id), [1, 2, 3]);
});
