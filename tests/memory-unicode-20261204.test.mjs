// 2026-12-04：成员印象按 300 字截断时不能劈开 emoji 的代理对。
// 旧实现用裸 .slice(0,300)，切点落在 😀 中间会存下一个孤立的高位代理，
// 内存/UI/提示词里都变成乱码替换符。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-mem-unicode-'));
process.env.QQ_AGENT_DATA_DIR = tmp;
const { MemoryStore } = await import('../src/memory.js');

after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test('append 截断：299 个 a + 😀 不会留下孤立代理', () => {
  const store = new MemoryStore();
  store.append('group:9', 'memberImpression', 'a'.repeat(299) + '😀', { userId: '10001', target: 'x' });
  const content = store.query('group:9').memberImpression[0].content;
  assert.ok(content.length <= 300, `长度应 <=300，实际 ${content.length}`);
  assert.equal(LONE_SURROGATE.test(content), false, '不能出现孤立代理');
  assert.ok(content.endsWith('a') || content.endsWith('😀'), '截断应落在完整字符边界');
});

test('编辑成员印象同样按码点截断', () => {
  const store = new MemoryStore();
  store.append('group:10', 'memberImpression', '旧印象', { userId: '10002', target: 'y' });
  store.editMemberImpression('group:10', { userId: '10002', name: 'y', impressions: ['b'.repeat(299) + '😀'] });
  const content = store.query('group:10').memberImpression[0].content;
  assert.ok(content.length <= 300);
  assert.equal(LONE_SURROGATE.test(content), false);
});
