// 2026-11-25 第四轮深度挖掘（工具执行链 + 记忆巩固/迁移/缓存）回归网。
// 重点：依赖检查误判 P1、回滚删真消息 P1、dev_run 退出码丢失、预热失败锁死。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const slice = (src, from, to) => {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `找不到起点：${from}`);
  const b = src.indexOf(to, a);
  assert.ok(b > a, `找不到终点：${to}`);
  return src.slice(a, b);
};

test('P1 依赖检查：每个 provider 用独立 visited 副本，失败不污染其它依赖', () => {
  const src = read('src/skills/manager.js');
  const block = slice(src, 'const usable = providers.some', 'if (!usable)');
  assert.ok(block.includes('new Set(visited)'), '每个候选 provider 必须用独立 visited 副本');
  assert.ok(!/this\.isActive\(p\.ownerId, context, visited\)/.test(block), '不能再共享同一个 visited');
  // 纯逻辑实测：B 被判失败后不应让后续依赖 B 的检查短路通过
  const results = { B: false };
  const check = (id, visited) => {
    if (visited.has(id)) return true;       // 防环短路
    const next = new Set(visited); next.add(id);
    if (id === 'A') {
      // A 依赖 cap1(B 或 C) + cap2(仅 B)
      const cap1 = ['B', 'C'].some((p) => check(p, next));
      const cap2 = ['B'].some((p) => check(p, next));
      return cap1 && cap2;
    }
    return results[id] !== false;           // B=false, C=true
  };
  assert.equal(check('A', new Set()), false, 'B 不可用时 A 的依赖不应被误判为满足');
});

test('P1 迁移回滚：读取失败保留文件不再删档（避免抹掉真实新消息）', () => {
  const src = read('src/migrate.js');
  const block = slice(src, '} catch (error) {', '} else {');
  assert.ok(block.includes('failed += 1'), '失败必须记账');
  assert.ok(block.includes('logger.warn'), '失败必须留日志');
  assert.ok(!block.includes('fs.rmSync(target'), 'catch 里绝不能删文件');
  assert.ok(block.includes('continue'), '失败应跳过该文件而非当成成功删除');
});

test('P2 dev_run：输出上限在追加后截断，exit 行不再被截掉', () => {
  const src = read('src/harness/dev/executor.js');
  const push = slice(src, 'const push = (cur, d)', 'child.stdout');
  assert.ok(push.includes('next.length <= MAX_RUN_OUTPUT'), '追加后必须判长度');
  assert.ok(!push.includes('cur.length < MAX_RUN_OUTPUT ?'), '不能在追加前判断');
  const body = slice(src, 'const exitLine =', 'resolve(body');
  assert.ok(body.includes('exitLine,'), 'exit 行必须放最前');
  assert.ok(!body.includes('.slice(0, MAX_RUN_OUTPUT'), '不能再从头 slice 掉 exit');
  // 纯逻辑实测：单个 64KB chunk 时 exit 行仍在
  const MAX = 6000;
  let out = '';
  const push2 = (cur, d) => { const n = cur + d; return n.length <= MAX ? n : n.slice(0, MAX) + '\n…（输出过长已截断）'; };
  out = push2(out, 'x'.repeat(65536));
  const finalBody = [`exit=1`, `stdout:\n${out.trimEnd()}`].filter(Boolean).join('\n');
  assert.ok(finalBody.includes('exit=1'), '超长输出时 exit 行必须保留');
  assert.ok(finalBody.length < 7000, '输出必须有界');
});

test('P2 dev agent：imageIdx 跨轮保留，图片降级分支不再是死代码', () => {
  const src = read('src/harness/dev/executor.js');
  assert.ok(src.includes('let imageIdx = [];'), '必须声明 imageIdx');
  // 声明必须在 round 循环之前
  const declPos = src.indexOf('let imageIdx = [];');
  const roundPos = src.indexOf('for (let round = 0; round < maxRounds; round++)');
  assert.ok(declPos > 0 && roundPos > 0 && declPos < roundPos, 'imageIdx 必须在 round 循环外声明');
  const downgrade = slice(src, '} else if (imageIdx.length)', 'r = await chatCompletionWithRetry({');
  assert.ok(downgrade.includes('imageIdx = []'), '降级删完截图后必须清空索引');
});

test('P2 cache-warm：预热失败回滚 warmedAt（不会静默禁用 45 秒）', () => {
  const src = read('src/cache-warm.js');
  const block = slice(src, 'noteWarmFailure(error);', 'logger.info');
  assert.ok(block.includes('bucket.warmedAt = 0'), '失败必须归零 warmedAt');
  // 定时器上限逻辑直接查源码（起点在多处出现，不做 slice）
  assert.ok(src.includes('shapeWarmFirstQueuedAt'), '必须有首排队时间限制合并等待');
  assert.ok(src.includes('SHAPE_WARM_DELAY_MS * 2 - waited'), '定时器延迟必须有上限');
});

test('P2 consolidate：无 mid 消息用内容指纹，id 重排不重复入库', () => {
  const src = read('plugins/mem-layered/lib/consolidate.js');
  const fn = slice(src, 'function snippetKey(s)', '/**\n * 合并共激活链接');
  assert.ok(fn.includes('s.mid != null'), '有 mid 仍用 mid');
  assert.ok(fn.includes('s.ts') && fn.includes('s.uid') && fn.includes('s.text'), '无 mid 用内容指纹');
  assert.ok(!fn.includes('s.localId'), '不能再用可变的 localId 当 key');
  // 纯逻辑实测：id 变了但内容相同的两条，key 一致
  const key = (s) => s.mid != null ? `m:${s.mid}` : `c:${s.ts}|${s.uid || ''}|${s.text || ''}`;
  const old = { localId: 10, ts: 1000, uid: 'u1', text: '你好' };
  const fresh = { localId: 27, ts: 1000, uid: 'u1', text: '你好' };
  assert.equal(key(old), key(fresh), '同一条消息 id 重排前后 key 必须一致');
});

test('P3 桌宠：lastClick 只由 click 更新（非点击交互不误压冷却）', () => {
  const src = read('plugins/desktop-pet/lib/service.js');
  const fn = slice(src, 'function recordInteraction', 'function quotaReason');
  assert.ok(fn.includes("if (kind === 'click') lastClick = at;"), '只有 click 更新 lastClick');
  assert.ok(!/^\s*lastClick = at;/m.test(fn), '不能再无条件更新');
});
