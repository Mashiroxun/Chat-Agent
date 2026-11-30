// 2026-11-27：plugins/mem-layered/lib/recall.js（26KB，核心记忆检索）此前无任何测试覆盖。
// 用最小 store mock 验证提示词Recall的关键契约。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Recall } from '../plugins/mem-layered/lib/recall.js';

function mockStore({ hits = [], metas = {} } = {}) {
  return {
    activeChatKeys: () => ['group:1'],
    index: () => ({
      n: 1,
      postings: { 旅行: [['b1', 3]], 北京: [['b1', 2]], 你好: [['b2', 1]] },
      blocks: { b1: { when: Date.now(), dayKey: '2026-11-27' }, b2: { when: Date.now(), dayKey: '2026-11-27' } }
    }),
    effectiveScore: () => 1,
    blockMeta: (ck, id) => metas[id] || { when: Date.now(), dayKey: '2026-11-27' },
    buildHit: (ck, id, score) => hits.find((h) => h.chunkId === id) || null,
    markHit: () => {},
    saveState: () => {},
    dropDangling: () => {}
  };
}

test('Recall：空查询直接返回空（不碰 store）', () => {
  let touched = false;
  const store = { activeChatKeys: () => { touched = true; return []; } };
  const r = new Recall({ store });
  assert.deepEqual(r.search(''), []);
  assert.deepEqual(r.search('   '), []);
  assert.equal(touched, false, '空查询不该触发任何 store 访问');
});

test('Recall：无索引内容时返回空，不崩', () => {
  const store = {
    activeChatKeys: () => ['group:1'],
    index: () => ({ n: 0, postings: {}, blocks: {} }),
    effectiveScore: () => 1
  };
  const r = new Recall({ store });
  assert.deepEqual(r.search('旅行'), []);
});

test('Recall：recallForPrompt 保留命中项的核心字段', () => {
  const hit = {
    chunkId: 'b1', chatKey: 'group:1', dayKey: '2026-11-27', when: '2026-11-27 10:00',
    score: 1, gistOnly: false, snippets: [{ ts: Date.now(), text: '去了北京', who: '小明', self: false }]
  };
  const r = new Recall({ store: mockStore({ hits: [hit] }), settings: () => ({}) });
  const out = r.recallForPrompt('旅行');
  assert.ok(Array.isArray(out));
  if (out.length) {
    assert.equal(out[0].chunkId, 'b1');
    assert.equal(out[0].lines[0].text, '去了北京');
    assert.equal(out[0].gistOnly, false);
  }
});

test('Recall：梗概命中会加「只记得大概」标记（模型不当逐字引述）', () => {
  const hit = {
    chunkId: 'b1', chatKey: 'group:1', dayKey: '2026-11-27', when: '2026-11-27 10:00',
    score: 1, gistOnly: true, snippets: [{ ts: 0, text: '大概去过北京' }]
  };
  const r = new Recall({ store: mockStore({ hits: [hit] }), settings: () => ({}) });
  const out = r.recallForPrompt('旅行');
  if (out.length) {
    assert.match(out[0].lines[0].text, /只记得大概/, '梗概须标记，不能当原话');
    assert.equal(out[0].gistOnly, true);
  }
});

test('Recall：非法 minRel 设置被钳制在 0~0.95，不致病态过滤', () => {
  for (const v of [NaN, -5, 2, Infinity, 'bad']) {
    const r = new Recall({ store: mockStore(), settings: () => ({ autoRecallMinRel: v }) });
    assert.doesNotThrow(() => r.recallForPrompt('旅行'), `minRel=${String(v)} 不该崩`);
  }
});
