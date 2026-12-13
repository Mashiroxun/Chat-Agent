// 2026-12-04 群友反馈：机器人一直检测到自己的戳戳、无限回复。
// 根因：所有拍一拍都 onIncoming；机器人回拍的 notice（target=群友、pokeSelf=false）
// 也被当召唤，self_id 缺失/错号时形成回拍死循环。这里钉住纯函数的判定口径。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pokeWakeDecision } from '../src/app.js';

const T0 = 1_800_000_000_000;

test('只有拍机器人（pokeSelf=true）才唤醒模型', () => {
  assert.equal(pokeWakeDecision({ pokeSelf: false, evSelfId: '999', operatorId: '123', chatKey: 'group:1', now: T0 }).wake, false);
  assert.equal(pokeWakeDecision({ pokeSelf: true, evSelfId: '999', operatorId: '123', chatKey: 'group:1', now: T0 }).wake, true);
});

test('自己的回拍 / 身份缺失 / operator=self 一律不唤醒', () => {
  assert.equal(pokeWakeDecision({ pokeSelf: false, evSelfId: '999', operatorId: '999', chatKey: 'group:1', now: T0 }).wake, false);
  assert.equal(pokeWakeDecision({ pokeSelf: true, evSelfId: '', operatorId: '123', chatKey: 'group:1', now: T0 }).wake, false);
  assert.equal(pokeWakeDecision({ pokeSelf: true, evSelfId: '999', operatorId: '', chatKey: 'group:1', now: T0 }).wake, false);
  assert.equal(pokeWakeDecision({ pokeSelf: true, evSelfId: '999', operatorId: '999', chatKey: 'group:1', now: T0 }).wake, false);
});

test('同一会话 60 秒最多唤醒 8 次，第 9 次只存档不唤醒', () => {
  const wakeTimes = new Map();
  for (let i = 0; i < 8; i += 1) {
    const r = pokeWakeDecision({ pokeSelf: true, evSelfId: '999', operatorId: '123', chatKey: 'group:1', now: T0 + i * 1000, wakeTimes });
    assert.equal(r.wake, true, `第 ${i + 1} 次应唤醒`);
  }
  const blocked = pokeWakeDecision({ pokeSelf: true, evSelfId: '999', operatorId: '123', chatKey: 'group:1', now: T0 + 8000, wakeTimes });
  assert.equal(blocked.wake, false);
  assert.equal(blocked.reason, 'burst');
  // 60 秒窗口外的旧记录不占额度
  const later = pokeWakeDecision({ pokeSelf: true, evSelfId: '999', operatorId: '123', chatKey: 'group:1', now: T0 + 61000, wakeTimes });
  assert.equal(later.wake, true);
});

test('不同群独立计数；时钟回拨时旧记录按已过期处理（fail-open）', () => {
  const wakeTimes = new Map();
  for (let i = 0; i < 8; i += 1) {
    pokeWakeDecision({ pokeSelf: true, evSelfId: '999', operatorId: '123', chatKey: 'group:1', now: T0 + i, wakeTimes });
  }
  assert.equal(pokeWakeDecision({ pokeSelf: true, evSelfId: '999', operatorId: '123', chatKey: 'group:2', now: T0 }).wake, true);
  // 时间戳落在未来 = 不可信 = 视为已过期（不永久卡住）
  assert.equal(pokeWakeDecision({ pokeSelf: true, evSelfId: '999', operatorId: '123', chatKey: 'group:1', now: T0 - 3600_000, wakeTimes }).wake, true);
});
