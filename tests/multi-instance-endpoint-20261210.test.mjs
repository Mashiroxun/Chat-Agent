// 2026-12-10：多开（QQ_AGENT_PROFILE）的端点隔离回归。
//
// 背景（实测复现）：多开时主实例的 OneBot 3001 几乎总是开着，profile 实例自己的
// 端口反而没开。旧实现里 autoFillProtocol 只要看到「当前端口没开、探测到的端口在开」
// 就把 wsUrl 改写成探测结果 —— 于是 #2 首次启动直接连到主实例的协议端，
// 同一条消息被两个实例处理两遍（群里重复回复）。
// 实测证据：PROFILE=2 起实例后 data-2/config.json 的 wsUrl 落盘成 3001（而非默认 3201）。
//
// 同一类问题还有 WebUI 端口写死 5099：#2 的「一键接入」会登录 #1 的协议端，
// 而 protocol-onboard 注入前有「先卸掉别的号」的既有逻辑（否则两个 OneBot 抢 3001），
// 于是 #2 点一次接入就把 #1 正在用的机器人踢下线。
//
// 这里锁定四件事：
//   1. isOwnProtocolEndpoint 的判定（主实例恒 true；profile 只认自己 offset 的端口）；
//   2. webuiPort / defaultWebuiBaseUrl 随 profile 偏移；
//   3. 主实例的默认端点一个都没变（零回归）；
//   4. 四处调用点确实接上了这套逻辑（源码契约）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { isOwnProtocolEndpoint } from '../src/protocol-detect.js';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ── 1. 端点归属判定 ──────────────────────────────────────────────────────

test('主实例：任何探测结果都算自己的（保持原行为，零回归）', () => {
  assert.equal(isOwnProtocolEndpoint({ wsPort: 3001 }, { secondary: false, offset: 0 }), true);
  assert.equal(isOwnProtocolEndpoint({ wsPort: 9999 }, { secondary: false, offset: 0 }), true);
  assert.equal(isOwnProtocolEndpoint({}, { secondary: false }), true);
  assert.equal(isOwnProtocolEndpoint(null, { secondary: false }), true);
});

test('多开实例：只认自己偏移后的端口，主实例的 3001 必须拒绝', () => {
  // #2 期望 3201
  assert.equal(isOwnProtocolEndpoint({ wsPort: 3201 }, { secondary: true, offset: 200 }), true);
  // 主实例的 3001 —— 正是实测里被误连的那个
  assert.equal(isOwnProtocolEndpoint({ wsPort: 3001 }, { secondary: true, offset: 200 }), false);
  // 另一个实例（#3 的 3301）也不能认
  assert.equal(isOwnProtocolEndpoint({ wsPort: 3301 }, { secondary: true, offset: 200 }), false);
});

test('多开实例：#3 认 3301；缺端口 / 0 / 非数字一律拒绝', () => {
  assert.equal(isOwnProtocolEndpoint({ wsPort: 3301 }, { secondary: true, offset: 300 }), true);
  assert.equal(isOwnProtocolEndpoint({}, { secondary: true, offset: 300 }), false);
  assert.equal(isOwnProtocolEndpoint({ wsPort: 0 }, { secondary: true, offset: 300 }), false);
  assert.equal(isOwnProtocolEndpoint({ wsPort: 'abc' }, { secondary: true, offset: 300 }), false);
  assert.equal(isOwnProtocolEndpoint(null, { secondary: true, offset: 300 }), false);
});

// ── 2/3. 真实模块求值：端口偏移与主实例零回归 ─────────────────────────────
//
// 必须起子进程：profile.js 的 PROFILE_ID 是模块顶层求值的，同进程内换 env 不会重算。

function evalInChild(env) {
  const srcUrl = pathToFileURL(path.join(APP, 'src')).href + '/';
  const code = `
    console.log = () => {}; console.warn = () => {};
    const base = ${JSON.stringify(srcUrl)};
    const p = await import(base + 'profile.js');
    const w = await import(base + 'protocol-webui.js');
    const c = await import(base + 'config.js');
    process.stdout.write('###JSON###' + JSON.stringify({
      webuiPort: p.webuiPort(),
      baseUrl: w.defaultWebuiBaseUrl(),
      serverPort: c.DEFAULT_CONFIG.server.port,
      wsUrl: c.DEFAULT_CONFIG.protocol.wsUrl,
      httpUrl: c.DEFAULT_CONFIG.protocol.httpUrl,
      dataDir: p.dataDirName()
    }));
  `;
  const childEnv = { ...process.env, ...env };
  // QQ_AGENT_PORT 会覆盖 server.port，测默认值时必须去掉
  delete childEnv.QQ_AGENT_PORT;
  if (!('QQ_AGENT_PROFILE' in env)) delete childEnv.QQ_AGENT_PROFILE;
  // QQ_AGENT_DATA_DIR 不删：_setup.mjs 已把它指到系统临时目录，子进程沿用即可。
  // 删掉会让 config.js 把 DATA_DIR 固化成源码树的真实 data/ —— 单测不该碰它。
  // （本文件只读 DEFAULT_CONFIG 常量，但"不碰真实数据目录"这条边界要守住。）
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: childEnv, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const raw = String(r.stdout).split('###JSON###')[1];
  assert.ok(raw, `子进程没有输出 JSON：${r.stdout}\n${r.stderr}`);
  return JSON.parse(raw);
}

test('主实例默认端点一个都没变（零回归）', () => {
  const v = evalInChild({});
  assert.equal(v.dataDir, 'data');
  assert.equal(v.serverPort, 3210);
  assert.equal(v.wsUrl, 'ws://127.0.0.1:3001');
  assert.equal(v.httpUrl, 'http://127.0.0.1:3000');
  assert.equal(v.webuiPort, 5099);
  assert.equal(v.baseUrl, 'http://127.0.0.1:5099');
});

test('QQ_AGENT_PROFILE=2：数据目录 / HTTP 端口 / OneBot 端口 / WebUI 端口一起偏移', () => {
  const v = evalInChild({ QQ_AGENT_PROFILE: '2' });
  assert.equal(v.dataDir, 'data-2');
  assert.equal(v.serverPort, 3410);
  assert.equal(v.wsUrl, 'ws://127.0.0.1:3201');
  assert.equal(v.httpUrl, 'http://127.0.0.1:3200');
  assert.equal(v.webuiPort, 5299);
  assert.equal(v.baseUrl, 'http://127.0.0.1:5299');
});

test('QQ_AGENT_PROFILE=3：WebUI 5399，不和 #2 撞', () => {
  const v = evalInChild({ QQ_AGENT_PROFILE: '3' });
  assert.equal(v.dataDir, 'data-3');
  assert.equal(v.serverPort, 3510);
  assert.equal(v.wsUrl, 'ws://127.0.0.1:3301');
  assert.equal(v.webuiPort, 5399);
});

// ── 4. 调用点契约 ────────────────────────────────────────────────────────

test('autoFillProtocol 接了多开守卫，且守卫排在「组装 next」之前', () => {
  const src = fs.readFileSync(path.join(APP, 'src/app.js'), 'utf8');
  const guardAt = src.indexOf('isOwnProtocolEndpoint(hit');
  assert.ok(guardAt > 0, 'autoFillProtocol 必须调用 isOwnProtocolEndpoint');
  const writeAt = src.indexOf('const next = {};', guardAt);
  assert.ok(writeAt > guardAt, '守卫必须排在「组装 next」之前，否则地址已经被改了');
  assert.match(src, /import \{[^}]*isOwnProtocolEndpoint[^}]*\} from '\.\/protocol-detect\.js'/);
  // 守卫必须真的用上 isSecondary / portOffset，不能是死代码
  assert.match(src, /isOwnProtocolEndpoint\(hit,\s*\{\s*secondary:\s*isSecondary\(\),\s*offset:\s*portOffset\(\)\s*\}\)/);
});

test('用户手选目录（dir 非空）时不套守卫 —— 显式表态优先', () => {
  const src = fs.readFileSync(path.join(APP, 'src/app.js'), 'utf8');
  // 守卫条件必须是 `!dir && ...`：漏了 !dir，连接页手选目录会被 offset 拦死
  assert.match(src, /if \(!dir && !isOwnProtocolEndpoint\(hit/);
});

test('协议端 WebUI 探测端口跟着 profile 走，不再写死 5099', () => {
  const src = fs.readFileSync(path.join(APP, 'src/protocol-onboard.js'), 'utf8');
  assert.match(src, /isPortOpen\('127\.0\.0\.1',\s*webuiPort\(\)/);
  assert.doesNotMatch(src, /isPortOpen\('127\.0\.0\.1',\s*5099/);
});

test('createWebuiClient 默认地址来自 defaultWebuiBaseUrl()，不再写死字符串', () => {
  const src = fs.readFileSync(path.join(APP, 'src/protocol-webui.js'), 'utf8');
  assert.match(src, /baseUrl = defaultWebuiBaseUrl\(\)/);
  assert.doesNotMatch(src, /baseUrl = 'http:\/\/127\.0\.0\.1:5099'/);
});

test('多开守卫的放弃结果带 skipped 标记，日志原样说出原因而不是「与当前设置一致」', () => {
  const src = fs.readFileSync(path.join(APP, 'src/app.js'), 'utf8');
  assert.match(src, /skipped:\s*'not-own-endpoint'/);
  // 日志分支顺序：skipped 必须排在 found 之前，否则又会落到"与当前设置一致"
  const skippedAt = src.indexOf('else if (r?.skipped)');
  const foundAt = src.indexOf('else if (r?.found)');
  assert.ok(skippedAt > 0, 'runAutoFill 必须单独处理 skipped');
  assert.ok(foundAt > skippedAt, 'skipped 分支必须排在 found 之前');
});

test('桌面端「打开控制台」的地址按发起窗口的 profile 偏移', () => {
  const src = fs.readFileSync(path.join(APP, 'electron/main.js'), 'utf8');
  // 主进程没有 QQ_AGENT_PROFILE，模块加载时 portOffset() 恒 0 —— 不能再把
  // 地址冻结成常量。必须按 event.sender 反查窗口账号，IPC 时现拼。
  assert.match(src, /function protocolConsoleUrl\(which, profile\)/);
  assert.match(src, /const off = Number\(profile\) \* 100;/);
  assert.match(src, /5099 \+ off/);
  assert.match(src, /6099 \+ off/);
  assert.match(src, /function accountProfileForWindow\(win\)/);
  assert.doesNotMatch(src, /PROTOCOL_CONSOLE_URLS/);
});
