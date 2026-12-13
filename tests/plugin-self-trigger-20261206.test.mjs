// 2026-12-06 插件/技能自激与重复触发专项回归。
//
// 覆盖三条本轮修掉的「同类拍一拍/弹窗」路径：
//   ① media-download：同一个会话同一视频 10 分钟内只认领一次，
//      失败释放、成功保留；跨会话互不影响（引用/重贴不会重复下载）。
//   ② image-generate：生成/下载/发送共享一个小于 tool-guard 120s 的总预算，
//      避免护栏超时后后台继续 sendImage（孤儿消息/模型重试后的第二份图）。
//   ③ random-image：并发占位按 chatKey 分桶，且不再被默认 cooldownMs=0 关掉。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-self-trigger-'));
process.env.QQ_AGENT_DATA_DIR = TMP;

const media = (await import('../plugins/media-download/index.js')).internals;
const imageGenMod = await import('../skills/image-generate/index.js');
const imageGen = imageGenMod.internals;
const keyword = (await import('../skills/keyword-reply/index.js')).internals;
const helpBoard = (await import('../skills/help-board/index.js')).internals;
const { SetuSource } = await import('../skills/random-image/downloader.js');
const { TOOL_GUARD } = await import('../src/tool-guard.js');
const APP = path.resolve(import.meta.dirname, '..');

after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

test('media-download：同会话同平台 id 只认领一次，失败释放、成功锁 10 分钟', () => {
  media.__resetRecent();
  const now = 1_700_000_000_000;
  const first = media.beginRecent('group:1', 'bilibili', 'BV1xx411c7mD', now);
  assert.equal(first.ok, true, '首次应认领');
  assert.equal(media.beginRecent('group:1', 'bilibili', 'BV1xx411c7mD', now + 1000).ok, false, '进行中应跳过');

  media.finishRecent(first.key, false, now + 2000);
  assert.equal(media.beginRecent('group:1', 'bilibili', 'BV1xx411c7mD', now + 3000).ok, true, '失败后应允许重试');

  const second = media.beginRecent('group:1', 'bilibili', 'BV1xx411c7mD', now + 4000);
  media.finishRecent(second.key, true, now + 5000);
  assert.equal(media.beginRecent('group:1', 'bilibili', 'BV1xx411c7mD', now + 6000).ok, false, '成功后 10 分钟内应跳过');
  assert.equal(
    media.beginRecent('group:1', 'bilibili', 'BV1xx411c7mD', now + media.RECENT_TTL_MS + 7000).ok,
    true,
    '超过 TTL 后应允许再次处理'
  );

  assert.equal(media.beginRecent('group:2', 'bilibili', 'BV1xx411c7mD', now + 8000).ok, true, '跨群互不影响');
  assert.equal(media.recentKey('', 'bilibili', 'BV1xx411c7mD'), '', '缺会话上下文时不建键');
  media.__resetRecent();
});

test('media-download：provider 在开始下载前认领，失败会释放', () => {
  const src = fs.readFileSync(path.join(APP, 'plugins/media-download/index.js'), 'utf8');
  const fn = src.slice(src.indexOf("'media.download':"), src.indexOf('}\n};', src.indexOf("'media.download':")));
  assert.ok(fn, '找到 media.download provider');
  assert.match(fn, /beginRecent\(chatKey, platform, bvid\)/, 'B站必须在下载前认领');
  assert.match(fn, /beginRecent\(chatKey, platform, awemeId\)/, '抖音必须在下载前认领');
  assert.match(fn, /finishRecent\(claim\.key, false\)/, 'catch 必须释放失败认领');
  assert.match(fn, /finishRecent\(claim\.key, true\)/, '成功必须保留认领');
});

test('image-generate：总预算严格小于 tool-guard，并压住生成/下载/发送最后期限', () => {
  assert.ok(imageGen.TASK_BUDGET_MS > 0);
  assert.ok(
    imageGen.TASK_BUDGET_MS < TOOL_GUARD.timeoutMs - 10000,
    `总预算 ${imageGen.TASK_BUDGET_MS}ms 必须给 tool-guard ${TOOL_GUARD.timeoutMs}ms 留出余量`
  );
  assert.ok(imageGen.SEND_BUDGET_MS < TOOL_GUARD.timeoutMs, '发送截止也必须早于 tool-guard');

  const now = 1_700_000_000_000;
  assert.equal(imageGen.remainingMs(now + 5000, now), 5000);
  assert.equal(imageGen.remainingMs(now - 1, now), 0);
  assert.equal(imageGen.remainingMs(0, now), Infinity, '未设置 deadline 保持旧行为');
  assert.equal(imageGen.budgetedTimeout(120000, now + 5000, now), 5000, '生成超时必须被总预算压低');
  assert.equal(imageGen.budgetedTimeout(120000, now - 1, now), 0, '预算耗尽返回 0');
  assert.equal(imageGen.budgetedTimeout(120000, 0, now), 120000, '无 deadline 时配置不变');

  const src = fs.readFileSync(path.join(APP, 'skills/image-generate/index.js'), 'utf8');
  assert.match(src, /callWithRetry\(settings, buildBody\(settings, prompt, size, count\), deadline\)/, '工具路径必须传 deadline');
  assert.match(src, /remainingMs\(deadline\) < 500/, '物化阶段必须检查总预算');
  assert.match(src, /Date\.now\(\) >= sendDeadline/, '发送前必须检查发送截止');
});

test('image-generate：总预算耗尽时下载阶段直接收工，不再发网络请求', async () => {
  let fetched = 0;
  imageGenMod.setup({
    config: () => ({}),
    log: () => {},
    warn: () => {},
    registerTool: () => {},
    fetch: async () => { fetched += 1; throw new Error('不应该发起网络请求'); }
  });
  await assert.rejects(
    imageGen.downloadImage('https://example.com/a.png', {
      downloadTimeoutMs: 60000,
      maxImageBytes: 1024 * 1024
    }, Date.now() - 1),
    /总时长预算已用尽/
  );
  assert.equal(fetched, 0, '预算已耗尽时不能再去下载');
});

test('keyword-reply / help-board：同一轮只让一个工具真正发消息', () => {
  const session = { id: 'sess-1', triggerText: '小明: 菜单' };
  const ctx = { session };
  assert.equal(keyword.replyAlreadySent(ctx, 1000), false);
  assert.equal(helpBoard.replyAlreadySent(ctx, 1000), false);

  // keyword 先发且命中的是帮助触发词：help-board 必须看到同一个 Symbol 认领并跳过。
  keyword.markReplySent(ctx, 'keyword-reply', 1000, '菜单');
  assert.equal(helpBoard.replyAlreadySent(ctx, 1001), true);
  // keyword 自己不应被同源认领挡住：同一批 unread 里的第二个关键词消息仍要回复。
  assert.equal(keyword.replyAlreadySent(ctx, 1001, 'keyword-reply'), false);

  // 同一批里只是「谢谢」命中关键词，不能把另一个人的 /help 吞掉。
  const sessionThanks = { id: 'sess-1b', triggerText: '小明: 谢谢 /help' };
  keyword.markReplySent({ session: sessionThanks }, 'keyword-reply', 1500, '谢谢');
  assert.equal(helpBoard.replyAlreadySent({ session: sessionThanks }, 1501), false);

  // 换一条触发消息 / 超过 5 秒 TTL 后恢复，不能把下一次菜单请求也吞掉。
  const next = { id: 'sess-1', triggerText: '小明: 再列一下功能' };
  assert.equal(helpBoard.replyAlreadySent({ session: next }, 1001), false);
  assert.equal(helpBoard.replyAlreadySent(ctx, 1000 + keyword.REPLY_CLAIM_TTL_MS + 1), false);

  // 反向：help-board 先发，keyword 看到认领。
  const session2 = { id: 'sess-2', triggerText: '小明: 帮助' };
  helpBoard.markReplySent({ session: session2 }, 'help-board', 2000);
  assert.equal(keyword.replyAlreadySent({ session: session2 }, 2001), true);
});

test('random-image：并发占位按会话隔离，默认 cooldownMs=0 也能挡住同会话重复', () => {
  const source = new SetuSource();
  const cfg = { cooldownMs: 0 };
  assert.equal(source.tryBeginSend(cfg, 'group:1'), true, '第一个请求应拿到占位');
  assert.equal(source.tryBeginSend(cfg, 'group:1'), false, '同一会话并发第二发必须被挡住');
  assert.equal(source.tryBeginSend(cfg, 'group:2'), true, '不同群可以各自取图');

  source.releaseHold('group:1');
  assert.equal(source.tryBeginSend(cfg, 'group:1'), true, '释放后应允许下一轮');

  source.inFlight.set('group:3', Date.now() - 130000);
  assert.equal(source.tryBeginSend(cfg, 'group:3'), true, '过期占位不能永久锁死会话');

  source.releaseHold('group:1');
  source.releaseHold('group:2');
  source.releaseHold('group:3');
});
