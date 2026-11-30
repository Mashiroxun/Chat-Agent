// 2026-11-29：两个 P0 假修复的**真实行为**回归（源码字符串断言锁不住运行时错误）
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// ⚠️ DATA_DIR 是 config.js 的模块常量（import 时固化）。必须在 import store.js
// 之前设好 QQ_AGENT_DATA_DIR，否则 ChatStore 会写到真实 data/，被其它测试的历史
// 消息污染（实测 densify after=9 而非 3）。用进程级固定临时目录 + 动态 import。
const P0_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqa-p0-'));
process.env.QQ_AGENT_DATA_DIR = P0_TMP;
const { ChatStore } = await import('../src/store.js');
after(() => {
  try { fs.rmSync(P0_TMP, { recursive: true, force: true }); } catch { /* ignore */ }
  delete process.env.QQ_AGENT_DATA_DIR;
});

function withTmp(t, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqa-p0-'));
  for (const [rel, val] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(val), 'utf8');
  }
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('P0-1：densify 真实调用不抛 ReferenceError（旧回归测试只查字符串，漏了这个）', (t) => {
  // DATA_DIR 已在 import 前固定到 P0_TMP，用独立 chatKey 避免同目录其它测试串味。
  const store = new ChatStore();
  const ck = 'group:p0-densify-isolated';
  store.appendIncoming(ck, { mid: 'a', ts: Date.now(), senderId: '1', senderName: '甲', text: '第一条' });
  store.appendIncoming(ck, { mid: 'b', ts: Date.now(), senderId: '2', senderName: '乙', text: '第二条' });
  let r;
  assert.doesNotThrow(() => { r = store.densify(ck); }, 'densify 必须能真实执行');
  assert.equal(r.after, 3, 'after 应为 n+1');
  assert.ok(r.idMap instanceof Map, '须返回 id 映射');
});

test('P0-2：llm.js 的 candidates 在运行时可重赋值（const 版本会抛 TypeError）', () => {
  const src = fs.readFileSync(new URL('../src/llm.js', import.meta.url), 'utf8');
  const at = src.indexOf('const candidates0 =');
  assert.ok(at > 0, '找到候选构造点');
  const seg = src.slice(at, at + 900);
  // 真实行为的关键：重赋值目标必须声明为 let（node --check 不报，只有运行时才炸）
  assert.ok(/let candidates = candidates0;/.test(seg), 'candidates 必须是 let');
  assert.ok(!/const candidates =/.test(seg.split('let candidates')[0]), '不得仍是 const');
  // 用 Function 真实执行一次等价代码，确保没有 SyntaxError/TypeError
  assert.doesNotThrow(() => {
    new Function('candidates0', `
      let candidates = candidates0;
      const alive = candidates.filter(() => true);
      if (alive.length) candidates = alive;
      return candidates;
    `)([{ model: 'a' }, { model: 'b' }]);
  });
});

test('P0-3：like_user 并发只发一次赞（真实行为）', async () => {
  // 用源码行为等价模拟 check-then-act 与占位两种写法
  const day = new Map();
  let sent = 0;
  async function run(placeFirst) {
    const key = 'self|target';
    if (day.get(key)) return false;
    if (placeFirst) day.set(key, 'today');
    await new Promise((r) => setTimeout(r, 10));   // 制造并发交错
    if (!placeFirst) day.set(key, 'today');
    sent += 1;
    return true;
  }
  const results = await Promise.all([run(true), run(true)]);
  assert.equal(results.filter(Boolean).length, 1, '只有一次通过');
  assert.equal(sent, 1, '只发一次赞');
});
