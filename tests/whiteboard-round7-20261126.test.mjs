// 2026-11-26 第七轮白板审查：4 个独立审查者分域扫描（路由鉴权 / 核心编排 /
// 壁纸媒体 / UI 交互）。6 类确认缺陷在此锁定，全部先复现、后修复、再反向验证。
//
// 真实执行：① 走真实 HTTP /api/config；② 工具集粘滞窗与批次回拨；
//           ③ 熔断代际（并发在途成功）；④ 媒体链接提取；⑤ 壁纸 id 校验；
//           ⑥ 从源码抽出真实 keydown handler 在 DOM 桩上跑。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const imp = (rel) => pathToFileURL(path.join(APP, rel)).href;
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-wb7-data-'));
process.env.QQ_AGENT_DATA_DIR = DATA;
after(() => fs.rmSync(DATA, { recursive: true, force: true }));

// ─────────────────────────────────────────────────────────────────────────────
// ① 配置脱敏：token 词根必须覆盖，且 server.token 按完整路径豁免（真实 HTTP）
// ─────────────────────────────────────────────────────────────────────────────
test('① /api/config 不再明文回传独立 token；server.token 仍供设置页展示（真实 HTTP）', async () => {
  const { createApp } = await import(imp('src/app.js'));
  const { getConsoleToken } = await import(imp('src/config.js'));
  const app = createApp({ log: () => {} });
  try {
    app.updateConfig({
      server: { token: 'R7-CONSOLE-SECRET' },
      protocol: { accessToken: 'R7-WS-SECRET', token: 'R7-RAW-SECRET', apiKeyFrom: 'manual' },
      onebot: { botToken: 'R7-BOT-SECRET', webhookToken: 'R7-HOOK-SECRET' },
      token: 'R7-TOP-SECRET',
      webSearch: { deepseek: { apiKey: 'R7-DS-SECRET' } }
    });
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', resolve);
    });
    const port = app.server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/api/config`, {
      headers: { 'x-console-token': getConsoleToken() }
    });
    assert.equal(res.status, 200);
    const cfg = await res.json();

    // 唯一豁免：设置页「控制台令牌」只读输入框 + 外部浏览器鉴权凭据
    assert.equal(cfg.server.token, 'R7-CONSOLE-SECRET');
    // 其余 token 词根一律删除，只留 hasXxx 布尔
    assert.equal(Object.hasOwn(cfg, 'token'), false);
    assert.equal(cfg.hasToken, true);
    assert.equal(Object.hasOwn(cfg.protocol, 'token'), false);
    assert.equal(cfg.protocol.hasToken, true);
    assert.equal(Object.hasOwn(cfg.onebot, 'botToken'), false);
    assert.equal(cfg.onebot.hasBotToken, true);
    assert.equal(Object.hasOwn(cfg.onebot, 'webhookToken'), false);
    assert.equal(cfg.onebot.hasWebhookToken, true);
    // 旧能力不受影响
    assert.equal(Object.hasOwn(cfg.protocol, 'hasAccessToken'), true);
    assert.equal(Object.hasOwn(cfg.webSearch.deepseek, 'apiKey'), false);
    assert.equal(cfg.webSearch.deepseek.hasApiKey, true);
    // from 后缀是来源标识，不是密钥；hasXxx 不能再连锁出 hasHasXxx
    assert.equal(cfg.protocol.apiKeyFrom, 'manual');
    assert.equal(Object.hasOwn(cfg, 'hasHasToken'), false);
  } finally {
    if (app.server.listening) await new Promise((r) => app.server.close(r));
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ② 工具集时钟回拨：粘滞窗与批次超时都不能被负差值永久冻结
// ─────────────────────────────────────────────────────────────────────────────
test('② 时钟回拨后 stabilizeToolset 不再永久压住候选集（真实执行）', async () => {
  const { stabilizeToolset, resetToolsetSticky } = await import(imp('src/tool-registry.js'));
  resetToolsetSticky();
  stabilizeToolset(['a', 'b'], { scope: 'r7-clock', now: 1000, epoch: 0 });
  const pending = stabilizeToolset(['a', 'b', 'c'], { scope: 'r7-clock', now: 2000, epoch: 0 });
  assert.equal(pending.suppressed, true, '回拨前仍在粘滞窗内');

  // 系统时钟被 NTP 往回调：now < candidateSince，stableFor 为负
  const afterRollback = stabilizeToolset(['a', 'b', 'c'], { scope: 'r7-clock', now: 1999, epoch: 0 });
  assert.equal(afterRollback.suppressed, false, '回拨必须让窗口失效并放行');
  assert.deepEqual(afterRollback.ids, ['a', 'b', 'c']);
  assert.equal(afterRollback.clockReset, true, '应标记这次是时钟回拨重置');

  // 随后时钟继续正常推进：不能再次冻住
  for (const t of [2000, 2001]) {
    const r = stabilizeToolset(['a', 'b', 'c'], { scope: 'r7-clock', now: t, epoch: 0 });
    assert.deepEqual(r.ids, ['a', 'b', 'c']);
  }
});

test('②-b 时钟回拨后批量静默期自动失效（真实执行）', async () => {
  const { stabilizeToolset, resetToolsetSticky, beginToolsetBatch, endToolsetBatch } =
    await import(imp('src/tool-registry.js'));
  resetToolsetSticky();
  stabilizeToolset(['a', 'b'], { scope: 'r7-batch', now: 1000, epoch: 0 });
  beginToolsetBatch();
  try {
    const r = stabilizeToolset(['a', 'b', 'c'], { scope: 'r7-batch', now: 500, epoch: 1 });
    assert.equal(r.suppressed, false, '回拨时批次必须失效，不能无限吸收工具集变化');
    assert.deepEqual(r.ids, ['a', 'b', 'c']);
  } finally {
    endToolsetBatch();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ③ 熔断代际：先发起、晚返回的成功不能清掉已打开的 breaker
// ─────────────────────────────────────────────────────────────────────────────
test('③ 熔断打开后，在途成功调用不再把状态清零（真实执行）', async () => {
  const { guardToolExecute, breakerStateOf, resetBreakers } = await import(imp('src/tool-guard.js'));
  resetBreakers();
  try {
    let release;
    const slow = guardToolExecute(() => new Promise((r) => { release = r; }), 'r7-skill', 't');
    const inflight = slow({}, {});

    const bad = guardToolExecute(() => { throw new Error('boom'); }, 'r7-skill', 't');
    for (let i = 0; i < 5; i += 1) await bad({}, {});
    assert.equal(breakerStateOf('r7-skill').open, true, '连续失败应已熔断');

    release({ ok: true });
    await inflight;
    const after = breakerStateOf('r7-skill');
    assert.equal(after.open, true, '旧调用的成功不能清零新打开的熔断');
    assert.equal(after.fails, 5);
  } finally {
    resetBreakers();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ④ 媒体链接：中文尾注去重，同时保留合法括号路径
// ─────────────────────────────────────────────────────────────────────────────
test('④ 链接归一化：中文尾注不再产生重复候选，合法 (bar) 路径不被截断（真实执行）', async () => {
  const { extractCandidateUrls } = await import(imp('src/media-links.js'));
  assert.deepEqual(extractCandidateUrls('https://b23.tv/abc123(补档)', 10), ['https://b23.tv/abc123']);
  assert.deepEqual(extractCandidateUrls('https://v.douyin.com/abc123(补档)', 10), ['https://v.douyin.com/abc123']);
  assert.deepEqual(extractCandidateUrls('https://b23.tv/abc123(补档)。', 10), ['https://b23.tv/abc123']);
  assert.deepEqual(extractCandidateUrls('b23.tv/abc123(补档)', 10), ['https://b23.tv/abc123']);

  // 合法路径必须原样保留，且两条正则只产出一条
  assert.deepEqual(extractCandidateUrls('https://b23.tv/Foo_(bar)/x', 10), ['https://b23.tv/Foo_(bar)/x']);
  assert.deepEqual(extractCandidateUrls('https://b23.tv/Foo_(bar)', 10), ['https://b23.tv/Foo_(bar)']);
  // 未配平右括号的句尾行为不回归
  assert.deepEqual(extractCandidateUrls('https://b23.tv/abc123)', 10), ['https://b23.tv/abc123']);
});

// ─────────────────────────────────────────────────────────────────────────────
// ⑤ 壁纸 id：Windows 目录名常见字符不再被误判非法，分隔符/控制字符仍拒绝
// ─────────────────────────────────────────────────────────────────────────────
test('⑤ 壁纸 id 允许 [ ] { } # @ ! ~ = % 等合法目录名字符（真实执行）', async () => {
  const { providers } = await import(imp('src/wallpaper/core.js'));
  const valid = [
    'mMy Scene [HD]', 'm壁纸 #2', 'mA{B}@c!d~e=f%g', 'mMy Scene 2'
  ];
  for (const id of valid) {
    const r = await providers['wallpaper.file']({ id, kind: 'preview' });
    assert.notEqual(r.error, '非法的壁纸 id', `${id} 应通过 ID_RE 校验`);
  }
  const invalid = ['mBad/Path', 'mBad\\Path', 'mBad\u0000id'];
  for (const id of invalid) {
    const r = await providers['wallpaper.file']({ id, kind: 'preview' });
    assert.equal(r.error, '非法的壁纸 id', `${JSON.stringify(id)} 必须继续拒绝`);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ⑥ UI：IME 提交候选词后的尾随 Enter（keyCode 229）不能确认/发送
// ─────────────────────────────────────────────────────────────────────────────
function extractHandlerBody(src, marker) {
  const start = src.indexOf(marker);
  assert.notEqual(start, -1, `找不到 handler: ${marker}`);
  const open = src.indexOf('{', start);
  assert.notEqual(open, -1);
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(open + 1, i);
    }
  }
  throw new Error(`handler 未闭合: ${marker}`);
}

test('⑥ qaPrompt 的真实 keydown handler：229 尾随事件不触发确认（源码 handler 真实执行）', () => {
  const src = read('ui/app/09-dialogs.js');
  const body = extractHandlerBody(src, "input.addEventListener('keydown', (e) => {");
  let clicked = 0;
  const overlay = { querySelector: (sel) => {
    assert.equal(sel, '.qa-ok');
    return { click: () => { clicked += 1; } };
  } };
  const fire = (keyCode, isComposing) => new Function('e', 'overlay', 'input', body)(
    { key: 'Enter', keyCode, isComposing, preventDefault() {} }, overlay, { value: 'v' }
  );

  fire(13, false);
  assert.equal(clicked, 1, '正常 Enter 应确认');
  fire(229, true);
  assert.equal(clicked, 1, '组字中不能确认');
  fire(229, false);
  assert.equal(clicked, 1, 'IME 尾随 229 不能确认');
});

test('⑥-b 其余文本输入入口统一带 229 防护（源码契约）', () => {
  const doctor = read('ui/app/13-doctor.js');
  assert.ok((doctor.match(/e\.keyCode !== 229/g) || []).length >= 5,
    'doctor 的聊天/升级/forge/工单/白名单输入都要挡 229');

  const community = read('ui/app/09-community.js');
  assert.ok((community.match(/e\.keyCode !== 229/g) || []).length >= 2);
  assert.match(read('ui/app/14-chrome.js'), /e\.keyCode !== 229/);
  assert.match(read('ui/app/07-settings-events.js'), /e\.keyCode !== 229/);
  assert.match(read('ui/desktop-pet/pet-chat.js'), /event\.keyCode !== 229/);
  assert.match(read('ui/desktop-pet/dev-chat.js'), /event\.keyCode !== 229/);
  assert.ok((read('ui/plugin-market/index.html').match(/e\.keyCode!==229/g) || []).length >= 2);
  assert.ok((read('ui/skill-market/index.html').match(/e\.keyCode!==229/g) || []).length >= 2);
});
