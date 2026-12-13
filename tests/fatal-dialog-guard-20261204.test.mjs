// 2026-12-04 群友反馈：点开始聊天后「无限弹 node 环境弹窗」。
// 代码层可确定的一部分：main.js 的未捕获异常框没有防重入 —— 异步原生框还开着时，
// 定时器/事件回调里的下一次异常会再弹一个（堆栈里全是 node:internal，用户看到的就是
// 「node 环境弹窗」）。这里钉住闸门口径 + 接线。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createFatalGuard } from '../electron/fatal-guard.js';

test('致命异常只放行第一个弹框，其余只记日志', () => {
  const g = createFatalGuard();
  assert.equal(g.claim(), true, '第一个异常负责弹框');
  for (let i = 0; i < 20; i += 1) assert.equal(g.claim(), false, '后续异常不得再叠框');
  assert.equal(g.count, 21);
  assert.equal(g.claimed, true);
});

test('多个处理器实例互不影响（测试/多实例隔离）', () => {
  const a = createFatalGuard();
  const b = createFatalGuard();
  assert.equal(a.claim(), true);
  assert.equal(b.claim(), true);
});

test('main.js 接线：uncaughtException 必须先过闸门再弹框', () => {
  const src = fs.readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  assert.match(src, /import \{ createFatalGuard \} from '\.\/fatal-guard\.js'/, '必须导入闸门');
  const start = src.indexOf("process.on('uncaughtException'");
  assert.ok(start >= 0, '必须保留 uncaughtException 处理器');
  const seg = src.slice(start, start + 1200);
  const claimAt = seg.indexOf('fatalGuard.claim()');
  const dialogAt = seg.indexOf('showDialog(');
  assert.ok(claimAt >= 0, '处理器必须调用 fatalGuard.claim()');
  assert.ok(dialogAt > claimAt, '先认领资格，再弹框');
  assert.ok(seg.includes('if (!fatalGuard.claim()) return;'), '未认领到资格必须直接返回');
});
