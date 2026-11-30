// 2026-11-29（RACE BUG-1）真实行为回归：
// 记忆整理跨 LLM await 写回，不得覆盖期间并发新增/编辑的印象。
// 走真实模块 + 临时数据目录；源码字符串断言锁不住这类运行时竞态。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqa-race-'));
process.env.QQ_AGENT_DATA_DIR = TMP;   // 必须在 import src/* 之前设置（DATA_DIR 是模块常量）

// 动态 import：确保上面的 env 先生效，绝不污染真实 data/
const { setConfigProvider } = await import('../src/config.js');
const { MemoryStore } = await import('../src/memory.js');
const { ChatStore } = await import('../src/store.js');
const { Orchestrator } = await import('../src/orchestrator.js');

after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const snap = (mem, ck, uid) => {
  const m = mem.members(ck).find((x) => String(x.userId) === String(uid));
  return m ? m.impressions : [];
};

test('RACE-1a：期间纯新增 → 整理写回保留新印象，且原 createdAt 不被改写', () => {
  const mem = new MemoryStore();
  const ck = 'group:race-a';
  const uid = '111111';
  mem.append(ck, 'memberImpression', '旧印象A', { userId: uid, target: '老王' });
  mem.append(ck, 'memberImpression', '旧印象B', { userId: uid, target: '老王' });
  const base = snap(mem, ck, uid);
  assert.equal(base.length, 2);

  // 模拟 LLM 在途：并发追加 C，记下它的时间戳
  const c = mem.append(ck, 'memberImpression', '★并发新增C', { userId: uid, target: '老王' });
  const cAt = c.createdAt;

  const r = mem.replaceConsolidatedMember(
    ck, { userId: uid, name: '老王' }, ['合并后的A'], { baseImpressions: base }
  );
  assert.notEqual(r.ok, false, '无删改时应写回成功');

  const afterList = mem.getMember(ck, uid).impressions;
  assert.ok(afterList.some((e) => e.content === '合并后的A'), '整理结果应写入');
  const kept = afterList.find((e) => e.content === '★并发新增C');
  assert.ok(kept, '并发新增的印象必须保留');
  assert.equal(kept.createdAt, cAt, '并发新增印象的 createdAt 必须原样保留');
});

test('RACE-1b：期间被删改 → 放弃本次整理，用户操作优先', () => {
  const mem = new MemoryStore();
  const ck = 'group:race-b';
  const uid = '222222';
  mem.append(ck, 'memberImpression', '旧印象A', { userId: uid, target: '老李' });
  mem.append(ck, 'memberImpression', '旧印象B', { userId: uid, target: '老李' });
  const base = snap(mem, ck, uid);

  // LLM 在途期间用户手动删掉 B、改成 B'
  mem.editMemberImpression(ck, { userId: uid, name: '老李', impressions: ['旧印象A', '用户手改B'] });

  const r = mem.replaceConsolidatedMember(
    ck, { userId: uid, name: '老李' }, ['合并后的A'], { baseImpressions: base }
  );
  assert.equal(r.ok, false, '检测到删改应放弃');
  assert.equal(r.conflict, true);

  const afterList = mem.getMember(ck, uid).impressions.map((e) => e.content).sort();
  assert.deepEqual(afterList, ['旧印象A', '用户手改B'].sort(), '用户当前印象不能被整理覆盖');
});

test('RACE-1c：整理期间磁盘读不出来 → 放弃写回，绝不覆盖读不出来的文件', () => {
  const mem = new MemoryStore();
  const ck = 'group:race-c';
  const uid = '333333';
  mem.append(ck, 'memberImpression', '旧印象A', { userId: uid, target: '老张' });
  const base = snap(mem, ck, uid);

  // 把磁盘文件写坏，模拟读失败
  const file = path.join(TMP, 'memory', ck.replace(/[^a-z0-9_]/gi, '_'), `${uid}.json`);
  fs.writeFileSync(file, '{ invalid json', 'utf8');

  const r = mem.replaceConsolidatedMember(
    ck, { userId: uid, name: '老张' }, ['整理结果'], { baseImpressions: base }
  );
  assert.equal(r.ok, false);
  assert.equal(r.conflict, true, '读失败必须放弃写回');
});

test('RACE-1d：端到端 — 整理跨 LLM await 期间并发新增，最终不丢失（真实 Orchestrator + mock HTTP）', async () => {
  const LLM_DELAY = 120;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'mock', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: 'mock',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '{"impressions":["合并后的旧印象A"]}' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
        }));
      }, LLM_DELAY);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  setConfigProvider(() => ({
    api: { model: 'mock-model', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'x', protocol: 'openai' },
    memory: { useChatModel: true, consolidateMinImpressions: 1, maxImpressionsPerMember: 5, consolidateMinIntervalMs: 0 },
    memberNotes: {}
  }));

  try {
    const store = new ChatStore();
    const memory = new MemoryStore();
    const ck = 'group:race-d';
    const uid = '888888';
    for (let i = 0; i < 3; i++) {
      store.appendIncoming(ck, { mid: 1000 + i, senderId: uid, senderName: '老王', text: `闲聊${i}` });
    }
    memory.append(ck, 'memberImpression', '旧印象A', { userId: uid, target: '老王' });
    memory.append(ck, 'memberImpression', '旧印象B', { userId: uid, target: '老王' });

    const orch = new Orchestrator({ store, memory, sender: {}, sessions: {}, onebot: {} });
    const p = orch.consolidateMemoryForChat(ck).catch((e) => ({ error: String(e?.message || e) }));
    await new Promise((r) => setTimeout(r, 30));
    const c = memory.append(ck, 'memberImpression', '★并发新增印象C', { userId: uid, target: '老王' });
    await p;

    const finalList = memory.query(ck).memberImpression;
    const kept = finalList.find((e) => e.content === '★并发新增印象C');
    assert.ok(kept, '端到端：LLM 在途期间新增的印象 C 必须保留');
    assert.equal(kept.createdAt, c.createdAt, '端到端：新增印象时间戳原样保留');
    assert.ok(finalList.some((e) => e.content.includes('合并后的旧印象A')), '端到端：整理结果应写入');
  } finally {
    await new Promise((r) => server.close(r));
  }
});
