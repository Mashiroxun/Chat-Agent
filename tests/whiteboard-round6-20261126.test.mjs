// 2026-11-26 第六轮白板审查：4 个独立审查者分域扫描此前未系统覆盖的模块。
// 9 条确认缺陷全部在此锁定；①②⑤ 为真实执行，③④⑥ 为纯函数真实执行，
// ⑧⑨ 起子进程做端到端复现，⑦⑩ 为源码契约（发版/ Electron 生命周期无法真跑）。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dns from 'node:dns';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const imp = (rel) => pathToFileURL(path.join(APP, rel)).href;
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 这台机器可能没装 git（发布脚本才需要）。端到端用例不能因此把全量测试拖红。
const gitAvailable = () => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-wb6-data-'));
process.env.QQ_AGENT_DATA_DIR = DATA;
const TMP_DIRS = [DATA];
const freshDir = (prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(d);
  return d;
};
after(() => {
  for (const d of TMP_DIRS) fs.rmSync(d, { recursive: true, force: true });
});

// ─────────────────────────────────────────────────────────────────────────────
// ① SSRF：展开式 IPv4-mapped IPv6 必须按内网地址拦下（真实 DNS 级）
// ─────────────────────────────────────────────────────────────────────────────

test('SSRF：展开式 ::ffff:7f00:1 不再绕过 DNS 级内网校验（真实执行）', async () => {
  const original = dns.promises.lookup;
  dns.promises.lookup = async () => [{ address: '0:0:0:0:0:ffff:7f00:1', family: 6 }];
  try {
    const { validateFetchUrl, isPrivateIp, isLoopbackIp } = await import(imp('src/safe-fetch.js'));
    assert.equal(isPrivateIp('0:0:0:0:0:ffff:7f00:1'), true, '展开式映射地址必须判内网');
    assert.equal(isLoopbackIp('0:0:0:0:0:ffff:7f00:1'), true, '展开式映射环回必须判环回');
    assert.equal(isPrivateIp('64:ff9b:0:0:0:0:7f00:1'), true, '展开式 NAT64 也必须判内网');
    assert.equal(isPrivateIp('2606:4700:4700::1111'), false, '正常公网 IPv6 不能误伤');
    await assert.rejects(
      () => validateFetchUrl('http://attacker.example/admin'),
      /域名解析到内网\/本机地址/,
      'DNS 返回展开式映射地址时必须在校验阶段拦下'
    );
  } finally {
    dns.promises.lookup = original;
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ② OneBot：在线时长锚点不能被重复状态广播重置（真实 WS）
// ─────────────────────────────────────────────────────────────────────────────

test('OneBot：selfInfo 补拉式重复 connected 广播不重置 firstOnlineAt（真实 WS）', async () => {
  const { WebSocketServer } = await import('ws');
  const { OneBotClient } = await import(imp('src/onebot.js'));
  const wss = new WebSocketServer({ port: 0 });
  await new Promise((r) => wss.once('listening', r));
  const c = new OneBotClient({
    wsUrl: `ws://127.0.0.1:${wss.address().port}`,
    httpUrl: 'http://127.0.0.1:1'   // 故意让 get_login_info 失败，贴近慢启动场景
  });
  try {
    await c.connect();
    await sleep(250);
    const t0 = c.firstOnlineAt;
    assert.ok(t0, '首次连接必须记下锚点');
    // 模拟"已在线很久后，一次 selfInfo 补拉再次触发 #setStatus(true)"：
    // disconnectedAt 是陈旧值，但 wasConnected 仍为 true，不应该重锚。
    c.disconnectedAt = Date.now() - 400000;
    await c.connect();
    await sleep(250);
    assert.equal(c.firstOnlineAt, t0, '重复 connected 广播不得把已在线时长清零');
  } finally {
    c.close();
    await new Promise((r) => wss.close(r));
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ③ 视觉探测：内容审核优先于 text-only（纯函数真实执行）
// ─────────────────────────────────────────────────────────────────────────────

test('视觉探测：审核拒绝 + only supports text 仍判 unknown，不误关看图', async () => {
  const { classifyVisionProbe } = await import(imp('src/vision-scan.js'));
  const mixed = 'safety check failed: content policy violation; this model only supports text input';
  assert.equal(classifyVisionProbe(400, mixed).verdict, 'unknown');
  assert.equal(classifyVisionProbe(400, 'safety violation').verdict, 'unknown');
  assert.equal(classifyVisionProbe(400, 'only supports text').verdict, 'no-vision', '真正的 text-only 仍要判死');
});

// ─────────────────────────────────────────────────────────────────────────────
// ④ 价格表：外部字段必须是 number，布尔/字符串不得蒙混（真实执行）
// ─────────────────────────────────────────────────────────────────────────────

test('远程价格表：非 number 字段不得变成假价格（真实执行）', async () => {
  const { normalizePriceFeed } = await import(imp('src/price-feed.js'));
  const r = normalizePriceFeed({ prices: [
    { id: 'bad-bool', in: true, out: false },
    { id: 'bad-both', in: '3', out: '4' },
    { id: 'half-str', in: '3', out: 4 },
    { id: 'ok', in: 1, out: 2, cached: false }
  ] });
  // 两侧都不是真 number → 整条丢弃（旧实现会把 true/false 变成 1/0）
  assert.equal(r.prices['bad-bool'], undefined);
  assert.equal(r.prices['bad-both'], undefined);
  assert.equal(r.dropped, 2);
  // 既有契约是"至少一侧是数字"，另一侧缺失按 0 补，不是整条丢弃；
  // 但字符串不能再被 Number() 偷偷转成价格。
  assert.deepEqual(r.prices['half-str'], { in: 0, out: 4, cached: null, src: 'remote' });
  assert.deepEqual(r.prices.ok, { in: 1, out: 2, cached: null, src: 'remote' });
});

// ─────────────────────────────────────────────────────────────────────────────
// ⑤ DeepSeek 中转站：补 host:null 兜底（真实执行）
// ─────────────────────────────────────────────────────────────────────────────

test('思考方言：中转站下的 deepseek-chat 仍走 deepseek 参数（真实执行）', async () => {
  const { detectDialect, buildThinkingParams } = await import(imp('plugins/thinking-adapters/dialects.js'));
  const d = detectDialect({ baseUrl: 'https://gateway.mycorp.com/v1', model: 'deepseek-chat' });
  assert.equal(d.dialect, 'deepseek');
  assert.deepEqual(
    buildThinkingParams({ mode: 'off', dialect: d.dialect, effort: 'low' }).params,
    { thinking: { type: 'disabled' } }
  );
  // 官方与专用网关不受影响
  assert.equal(detectDialect({ baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' }).dialect, 'deepseek');
  assert.equal(detectDialect({ baseUrl: 'https://token.sensenova.cn/v1', model: 'deepseek-chat' }).dialect, 'sensenova');
});

// ─────────────────────────────────────────────────────────────────────────────
// ⑥ 发版基线：排除当前版本 tag（纯函数真实执行 + 源码契约）
// ─────────────────────────────────────────────────────────────────────────────

test('发版基线：打完 tag 后不再把当前版本自己选成基线', async () => {
  const { pickPrevVersionTagFromList } = await import(imp('scripts/lib/release-version.mjs'));
  const list = 'v0.4.9.5\nv0.4.9.6\nv0.4.9.4-hotfix\n';
  assert.equal(pickPrevVersionTagFromList(list), 'v0.4.9.6', '旧调用方（verify）行为不变');
  assert.equal(pickPrevVersionTagFromList(list, 'v0.4.9.6'), 'v0.4.9.5');
  assert.equal(pickPrevVersionTagFromList(list, '0.4.9.6'), 'v0.4.9.5', '带/不带 v 都要排除');
  assert.ok(
    read('scripts/make-patch.mjs').includes('pickPrevVersionTagFromList(listed, `v${version}`)'),
    'make-patch 必须把当前版本传给共享判据'
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// ⑦ 发版重命名：旧路径必须进 deletions（子进程端到端）
// ─────────────────────────────────────────────────────────────────────────────

test('补丁包：git 重命名要同时带新文件和旧路径删除（子进程真实执行）', (t) => {
  if (!gitAvailable()) return t.skip('本机未安装 git，跳过端到端重命名用例');
  const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const dir = freshDir('qa-wb6-patch-');
  git(['init', '-q'], dir);
  git(['config', 'user.email', 'a@b'], dir);
  git(['config', 'user.name', 't'], dir);
  fs.writeFileSync(path.join(dir, 'package.json'), '{"version":"0.4.9.5","dependencies":{"ws":"^8"}}\n');
  fs.writeFileSync(path.join(dir, 'version.json'), '{"version":"0.4.9.5","notes":"x"}\n');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src/old.js'), 'export const a=1;\n');
  git(['add', '.'], dir);
  git(['commit', '-qm', 'v1'], dir);
  git(['tag', 'v0.4.9.5'], dir);

  git(['mv', 'src/old.js', 'src/new.js'], dir);
  fs.writeFileSync(path.join(dir, 'package.json'), '{"version":"0.4.9.6","dependencies":{"ws":"^8"}}\n');
  fs.writeFileSync(path.join(dir, 'version.json'), '{"version":"0.4.9.6","notes":"x"}\n');
  git(['add', '-A'], dir);
  git(['commit', '-qm', 'v2'], dir);

  const scripts = path.join(dir, 'scripts');
  fs.mkdirSync(path.join(scripts, 'lib'), { recursive: true });
  fs.copyFileSync(path.join(APP, 'scripts/make-patch.mjs'), path.join(scripts, 'make-patch.mjs'));
  for (const f of fs.readdirSync(path.join(APP, 'scripts/lib'))) {
    fs.copyFileSync(path.join(APP, 'scripts/lib', f), path.join(scripts, 'lib', f));
  }
  execFileSync(process.execPath, [path.join(scripts, 'make-patch.mjs'), '--force', '--from', 'v0.4.9.5'], {
    cwd: dir, encoding: 'utf8'
  });
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'dist/patch-staging/manifest.json'), 'utf8'));
  assert.deepEqual(manifest.deletions, ['src/old.js'], '旧路径必须进删除清单');
  assert.ok(manifest.files.some((f) => f.path === 'src/new.js'), '新路径必须进变更清单');
});

// ─────────────────────────────────────────────────────────────────────────────
// ⑧ composition 预检：停用层无效组件不应让门禁变红（子进程真实执行）
// ─────────────────────────────────────────────────────────────────────────────

test('composition 预检：enabled:false 的层跳过组件文件检查', () => {
  const dir = freshDir('qa-wb6-compose-');
  fs.mkdirSync(path.join(dir, 'scripts'));
  const layer = path.join(dir, 'overrides/99-broken-disabled');
  fs.mkdirSync(layer, { recursive: true });
  fs.copyFileSync(path.join(APP, 'scripts/check-composition.mjs'), path.join(dir, 'scripts/check-composition.mjs'));
  fs.writeFileSync(path.join(layer, 'composition.json'),
    '{"version":1,"id":"x","enabled":false,"components":{"foo":"./does-not-exist.js"}}\n');
  const out = execFileSync(process.execPath, [path.join(dir, 'scripts/check-composition.mjs')], {
    cwd: dir, encoding: 'utf8'
  });
  assert.match(out, /预检通过/);
  assert.doesNotMatch(out, /文件不存在/, '停用层的无效路径不应报错');
});

// ─────────────────────────────────────────────────────────────────────────────
// ⑨ 桌宠拖放：preload 解析路径后必须让主进程登记（源码契约）
// ─────────────────────────────────────────────────────────────────────────────

test('桌宠拖放：webUtils 解析出的路径经专用 IPC 登记后才可发送', () => {
  const pre = read('electron/pet-chat-preload.cjs');
  assert.ok(pre.includes("ipcRenderer.invoke('qqa-chat:register-dropped-file', p)"),
    'preload 必须把真实拖放路径交给主进程登记');
  assert.equal(/const legacy = file\?\.path/.test(pre), false,
    '不得保留可被渲染进程伪造的 File.path 退路');

  const main = read('electron/desktop-pet.js');
  const at = main.indexOf("handleChat('qqa-chat:register-dropped-file'");
  assert.ok(at > 0, '主进程必须有专用登记 handler');
  const seg = main.slice(at, main.indexOf('listen(', at));
  assert.match(seg, /path\.isAbsolute\(abs\)/, '登记前校验绝对路径');
  assert.match(seg, /rememberPickedFile\(abs\)/, '登记后才能过 send 白名单');
});
