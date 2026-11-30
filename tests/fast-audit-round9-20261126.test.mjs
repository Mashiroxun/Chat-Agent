// 2026-11-26 第九轮快审：2 个 lite 审查者分扫 Electron IPC 边界与插件信任链
// （均回报"未发现"），主线程扫动态正则与路径拼接（无误报成 bug）。
// 另把此前存疑的 configReloadInFlight 拿出来构造确定性复现：确认 1 条真 bug。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const tick = () => new Promise((r) => setImmediate(r));

function extractHandlerBody(src, marker) {
  const start = src.indexOf(marker);
  assert.notEqual(start, -1, `找不到 handler: ${marker}`);
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(open + 1, i);
    }
  }
  throw new Error('handler 未闭合');
}

test('configUpdated 连续两次：在途守卫会丢掉第二次写入（源码 handler 真实执行）', async () => {
  const src = read('ui/app/02-sse-sessions.js');
  let body = extractHandlerBody(src, "es.addEventListener('status', (ev) => {");
  // 纯绑定改名，逻辑一字不改：兼容修复前的布尔守卫与修复后的序号代际。
  body = body.replace(/configReloadInFlight/g, 'flight.inFlight')
             .replace(/configReloadSeq/g, 'flight.seq');

  const flight = { inFlight: false, seq: 0 };
  const state = { config: { v: 0 }, configRemoteChangedAt: 0 };
  const resolvers = [];
  const api = async () => new Promise((resolve) => { resolvers.push(resolve); });
  let refreshes = 0;
  const fire = (data) => new Function(
    'ev', 'flight', 'scheduleStatusRefresh', 'api', 'state', body
  )({ data: JSON.stringify(data) }, flight, () => { refreshes += 1; }, api, state);

  // 普通状态事件不应触发配置拉取
  fire({ online: true });
  assert.equal(resolvers.length, 0);

  // A 写入 → 拉取在途；B 紧接着写入 → 必须也发出自己的拉取
  fire({ configUpdated: true });
  fire({ configUpdated: true });
  assert.equal(resolvers.length, 2, '第二次 configUpdated 不能被在途守卫吞掉');

  // 新请求先返回，旧请求后到：旧响应不得覆盖新落地的值
  // 2026-11-28 修（审查 P1）：GET /api/config 返回裸 config 对象（无 {config:…}
  // 包裹）—— mock 原来用包裹形状，handler 修复后按裸对象赋值，这里同步成裸形状。
  resolvers[1]({ v: 2 });
  await tick();
  resolvers[0]({ v: 1 });
  await tick();
  assert.equal(state.config.v, 2, '晚到的旧拉取不能回滚最新配置');
  assert.ok(state.configRemoteChangedAt > 0);
  assert.equal(refreshes, 3, '三个 status 事件都要刷新状态');
});

test('存疑复核记录：新实现用序号代际而不是布尔在途守卫（源码契约）', () => {
  const src = read('ui/app/02-sse-sessions.js');
  assert.match(src, /let configReloadSeq = 0;/);
  assert.match(src, /const seq = \+\+configReloadSeq;/);
  assert.match(src, /if \(seq !== configReloadSeq\) return;/);
  // 注释里会提到旧名字，这里只检查代码声明，不扫注释。
  assert.ok(!/let configReloadInFlight\s*=/.test(src));
  assert.ok(!/!changed \|\| configReloadInFlight/.test(src));
});
