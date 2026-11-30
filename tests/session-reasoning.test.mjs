// 会话详情「推理过程」的存档逻辑 —— 2026-11-20 加。
//
// 背景：会话详情原来只显示模型草稿（content），模型返回的 reasoning_content
// 只存在私有字段 _reasoning 里服务协议回传，会话存档被主动删掉。
// 现在另存一份 `reasoning` 给 UI；这里锁住三件事：
//   1. 没有思考时不写字段（空串）；
//   2. 正常思考原样保留（不 trim、不改写）；
//   3. 超长截断并标注原长度，避免 sessions/*.json 被撑爆。

import { test } from 'node:test';
import assert from 'node:assert/strict';

const { sessionReasoning, MAX_SESSION_REASONING } = await import('../src/reasoning-history.js');

test('sessionReasoning：没有思考 -> 空字符串', () => {
  assert.equal(sessionReasoning({}), '');
  assert.equal(sessionReasoning({ _reasoning: '' }), '');
  assert.equal(sessionReasoning({ _reasoning: '   \n\t ' }), '');
  assert.equal(sessionReasoning({ _reasoning: 123 }), '');
});

test('sessionReasoning：正常思考原样保留', () => {
  const raw = '先看群消息，再决定接不接。\n不 @ 我就不说话。';
  assert.equal(sessionReasoning({ _reasoning: raw }), raw);
});

test('sessionReasoning：超长截断并标注原长度', () => {
  const raw = 'x'.repeat(MAX_SESSION_REASONING + 10);
  const out = sessionReasoning({ _reasoning: raw });
  assert.equal(out.slice(0, MAX_SESSION_REASONING), 'x'.repeat(MAX_SESSION_REASONING));
  assert.equal(out[MAX_SESSION_REASONING], '\n');
  assert.match(out, /思考过长，已截断/);
  assert.match(out, new RegExp(`原文 ${raw.length} 字`));
});
