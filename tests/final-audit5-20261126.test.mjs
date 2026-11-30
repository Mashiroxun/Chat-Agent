// 2026-11-26 第四轮独立审查（不变量打破 / 多实例与长驻状态）回归测试。
//
// 覆盖 4 条已确认修复：
//   ① [P2] 记忆段 TTL 假设时间单调 → 时钟回拨冻结新人/新印象
//   ② [P2] 日志清理只在启动跑一次 → 长驻实例 KEEP_DAYS 与 256MB 截断双失效
//   ③ [P2] 服务端 configUpdated 事件前端不消费 → 多标签配置互相静默回滚
//   ④ [P3] 统计缓存只删过期条 → 频繁改配置时 key 无限累积
//
// ①③④ 走真实函数/真实模块，② 验证定时器绑定与实际清理。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const imp = (rel) => pathToFileURL(path.join(APP, rel)).href;
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

// ─────────────────────────────────────────────────────────────────────────────
// ① 记忆段 TTL 时钟回拨
// ─────────────────────────────────────────────────────────────────────────────

test('记忆段 TTL：时钟回拨后新人必须立刻进提示词（真实执行）', async () => {
  const { stickyMemoryText, resetStickyMemoryForTest } = await import(imp('src/memory-prompt-cache.js'));
  resetStickyMemoryForTest();
  const T = 1_000_000_000;
  const render = (ids) => `[${ids.join(',')}]`;
  const first = stickyMemoryText({ chatKey: 'qa-clock', userIds: ['u1'], render, ttlMs: 300000, now: T });
  assert.equal(first, '[u1]');

  // 时钟往回拨 1 小时，同时进来一个新成员 —— 旧实现差值为负恒真，继续吐 [u1]
  const afterRewind = stickyMemoryText({
    chatKey: 'qa-clock', userIds: ['u1', 'u2'], render, ttlMs: 300000, now: T - 3600000
  });
  assert.equal(afterRewind, '[u1,u2]', '回拨后不得继续冻结旧文本');

  // 再走一分钟仍应正常（新时间戳已重置为回拨后的 now）
  const next = stickyMemoryText({
    chatKey: 'qa-clock', userIds: ['u1', 'u2'], render, ttlMs: 300000, now: T - 3600000 + 60000
  });
  assert.equal(next, '[u1,u2]', 'TTL 内复用可以，但内容必须是回拨后的新文本');
});

test('记忆段 TTL：正常时间前进时冻结行为不变', async () => {
  const { stickyMemoryText, resetStickyMemoryForTest } = await import(imp('src/memory-prompt-cache.js'));
  resetStickyMemoryForTest();
  const T = 2_000_000_000;
  const render = (ids) => `[${ids.join(',')}]`;
  stickyMemoryText({ chatKey: 'qa-normal', userIds: ['u1'], render, ttlMs: 300000, now: T });
  const within = stickyMemoryText({
    chatKey: 'qa-normal', userIds: ['u1', 'u2'], render, ttlMs: 300000, now: T + 60000
  });
  assert.equal(within, '[u1]', 'TTL 内仍应冻结，避免翻转频率过高');
  const after = stickyMemoryText({
    chatKey: 'qa-normal', userIds: ['u1', 'u2'], render, ttlMs: 300000, now: T + 400000
  });
  assert.equal(after, '[u1,u2]', 'TTL 到点后应合并期间的新成员');
});

// ─────────────────────────────────────────────────────────────────────────────
// ② 日志定时清理
// ─────────────────────────────────────────────────────────────────────────────

test('日志系统：startAutoPrune 绑定定时器、可 unref、重复调用不叠加', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-prune-'));
  process.env.QQ_AGENT_DATA_DIR = tmp;
  const { logger } = await import(imp('src/logger.js'));
  let calls = 0;
  const orig = logger.prune.bind(logger);
  logger.prune = () => { calls += 1; orig(); };
  try {
    logger.startAutoPrune(60000);
    assert.ok(logger._autoPruneTimer, '必须创建定时器');
    assert.equal(typeof logger._autoPruneTimer.unref, 'function', '定时器必须 unref，不阻止进程退出');
    logger._autoPruneTimer._onTimeout();
    assert.equal(calls, 1, '定时器回调必须调用 prune');
    logger.startAutoPrune(60000);
    assert.equal(calls, 1, '重复调用不得叠加定时器');
  } finally {
    clearInterval(logger._autoPruneTimer);
    logger._autoPruneTimer = null;
    logger.prune = orig;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('日志系统：prune 确实删除过期日志并保留新日志（子进程真实执行）', () => {
  // logger.js 的 DATA_DIR 在模块加载时就固化了，必须与建目录在同一个新进程里做，
  // 否则会拿到上一条用例缓存的目录（上一条先 import 过 logger）。
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-prune2-'));
  const logs = path.join(tmp, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const old = path.join(logs, 'qq-agent-2020-01-01.log');
  fs.writeFileSync(old, 'old');
  const stale = Date.now() - 30 * 86400000;
  fs.utimesSync(old, stale / 1000, stale / 1000);
  const fresh = path.join(logs, 'qq-agent-2099-01-01.log');
  fs.writeFileSync(fresh, 'fresh');

  const body = `
    import { logger } from ${JSON.stringify(imp('src/logger.js'))};
    logger.prune();
    console.log('done');
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', body], {
    cwd: APP, env: { ...process.env, QQ_AGENT_DATA_DIR: tmp }, encoding: 'utf8', timeout: 30000
  });
  try {
    assert.equal(r.status, 0, `子进程失败：${r.stderr}`);
    assert.equal(fs.existsSync(old), false, '30 天前的日志必须被删除');
    assert.equal(fs.existsSync(fresh), true, '新日志必须保留');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('应用启动：调用 startAutoPrune，不只启动清一次', () => {
  const src = read('src/app.js');
  const at = src.indexOf('logger.prune();');
  assert.ok(at > 0, '启动时仍要清理一次');
  assert.match(src.slice(at, at + 120), /startAutoPrune\(\)/, '之后必须挂上周期清理');
});

// ─────────────────────────────────────────────────────────────────────────────
// ③ 多标签配置通知
// ─────────────────────────────────────────────────────────────────────────────

test('多标签配置：status handler 消费 configUpdated 并重拉权威配置', () => {
  const src = read('ui/app/02-sse-sessions.js');
  const at = src.indexOf("es.addEventListener('status'");
  assert.ok(at > 0, '必须存在 status 监听');
  const seg = src.slice(at, at + 1100);
  assert.match(seg, /configUpdated/, '必须读取服务端发的配置变更标记');
  assert.match(seg, /api\('\/api\/config'\)/, '必须重拉权威配置');
  // 2026-11-28 修（审查 P1）：GET /api/config 返回的是**裸 config 对象**
  // （routes/skills.js 直接 sanitizeConfig(getConfig())），原来按 data?.config
  // 判断恒为假 → state.config 永不更新 → 多标签配置静默回滚。断言同步到
  // 修复后的口径：直接把裸对象赋给 state.config。
  assert.match(seg, /state\.config\s*=\s*data;/, '必须更新本地配置副本（裸对象，无 {config:…} 包裹）');
  // 2026-11-26 第九轮：布尔在途守卫会丢掉第二次 configUpdated，
  // 改成序号代际后每个事件都拉一次，旧响应晚到也不覆盖新配置。
  assert.match(seg, /const seq = \+\+configReloadSeq/, '重拉必须有代际序号');
  assert.match(seg, /if \(seq !== configReloadSeq\) return/, '旧响应晚到不得落地');
  // 服务端确实在 4 处发这个事件
  const routes = read('src/routes/skills.js');
  assert.equal((routes.match(/emit\('status',\s*\{\s*configUpdated:\s*true\s*\}\)/g) || []).length, 4,
    '服务端配置写入点应发出通知');
});

// ─────────────────────────────────────────────────────────────────────────────
// ④ 统计缓存硬上限
// ─────────────────────────────────────────────────────────────────────────────

test('统计缓存：未过期条目超上限时按时间淘汰最老的', () => {
  const src = read('src/usage-stats.js');
  const at = src.indexOf('if (usageStatsCache.size > 32)');
  assert.ok(at > 0, '必须存在缓存裁剪');
  const seg = src.slice(at, at + 900);
  // 2026-11-27：TTL 判据改为时钟回拨安全的 expiredSince
  assert.match(seg, /expiredSince\(v\.at, USAGE_STATS_CACHE_TTL_MS, now\)/, '先按 TTL 删过期条');
  // 不能只删过期条 —— 频繁改配置时新条目全都未过期，一条都删不掉
  assert.match(seg, /\.sort\(\(a, b\) => a\[1\]\.at - b\[1\]\.at\)/, '仍超上限时按时间排序');
  assert.match(seg, /\.slice\(0, usageStatsCache\.size - 32\)/, '淘汰到硬上限');
});
