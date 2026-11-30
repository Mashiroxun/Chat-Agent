// 2026-11-22 第二批 P1 回归：插件网络准入、迁移落盘、导入前 flush、
// 重装即升级、本地贴纸读取、整包任意路径导入。
import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-round20-data-'));
process.env.QQ_AGENT_DATA_DIR = DATA;

const { ChatStore } = await import('../src/store.js');
const { checkPluginTrust } = await import('../src/plugin-loader.js');
const { runUpgrades } = await import('../src/upgrade.js');
const { unzipToModuleDir } = await import('../src/zip-install.js');
const { buildZip } = await import('../src/zip-build.js');
const { inspectBundle } = await import('../src/bundle.js');
const { downloadImageAsDataUrl } = await import('../src/tools.js');

const tmps = [];
function tmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmps.push(d);
  return d;
}

after(() => {
  for (const d of tmps) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch { /* ignore */ }
});

function moduleWith(name, code) {
  const dir = tmp(`qa-plug-${name}-`);
  fs.writeFileSync(path.join(dir, 'index.js'), code, 'utf8');
  return dir;
}

// ── P1-12：插件准入闸不能再被 node:http / undici / 裸 fetch 绕过 ──
test('插件静态准入：http/https/undici 与裸 fetch 一律拒绝，api.fetch 放行', () => {
  const bad = [
    ['http', "import http from 'node:http';"],
    ['https', "import https from 'https';"],
    ['http2', "import http2 from 'node:http2';"],
    ['undici', "import { request } from 'undici';"],
    ['fetch', "fetch('http://127.0.0.1:3210/api/status');"],
    ['global-fetch', "globalThis.fetch('http://127.0.0.1:3210/api/status');"],
    ['template-fetch', "const u = 'http://127.0.0.1:3210'; const x = `${fetch(u)}`;"]
  ];
  for (const [name, code] of bad) {
    const dir = moduleWith(name, code);
    const r = checkPluginTrust(name, path.join(dir, 'index.js'), dir);
    assert.equal(r.ok, false, `${name} 必须被拒绝：${JSON.stringify(r)}`);
  }
  const clean = moduleWith('clean', "export default async (api) => api.fetch('http://example.invalid/x');");
  assert.equal(checkPluginTrust('clean', path.join(clean, 'index.js'), clean).ok, true,
    'api.fetch 是受控通道，不能误伤');
  const stringOnly = moduleWith('string-only',
    "export default () => console.log('网络请统一用 api.fetch()，不要裸 fetch(url)');");
  assert.equal(checkPluginTrust('string-only', path.join(stringOnly, 'index.js'), stringOnly).ok, true,
    '字符串里提到 fetch() 不能误判为裸调用');
});

// ── P1-14：迁移写盘失败时不能记入 applied ──
test('版本迁移：saveConfig 抛错（落盘失败）不写 applied，下次启动会重试', () => {
  const dir = tmp('qa-upgrade-state-');
  const r = runUpgrades({
    dataDir: dir,
    version: 'test-version',
    log: () => {},
    saveConfig: () => { throw new Error('disk full'); }
  });
  assert.ok(r.failed.some((x) => x.id === 'thinking-route-opt-in'), '失败必须进入 failed');
  const stateFile = path.join(dir, 'upgrade-state.json');
  assert.ok(fs.existsSync(stateFile), '失败也要落账本（记录本轮版本）');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.applied['thinking-route-opt-in'], undefined, '没写进磁盘就不能标记已执行');
});

// ── P1-15：数据导入前必须 flush 待写存档 ──
test('导入前 flushChat：节流窗口内的新消息不会被 invalidate 丢掉', () => {
  const key = 'group:7200';
  const file = path.join(DATA, 'messages', 'group_7200.json');
  const store = new ChatStore(0);
  store.appendIncoming(key, { mid: 1, ts: Date.now(), senderId: '1', senderName: 'A', text: 'first' });
  store.appendIncoming(key, { mid: 2, ts: Date.now(), senderId: '1', senderName: 'A', text: 'second' });
  assert.equal(store.flushChat(key), true, '第二次追加应处在 300ms 节流窗口内');
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(disk.messages.map((m) => m.text), ['first', 'second']);
  assert.equal(store.flushChat(key), null, '没有待写内容时应返回 null（导入流程不能把它当失败）');
  assert.equal(store.flushChat('group:no-such-chat'), null);
  // invalidate 之后定时器不会再反向覆盖
  store.invalidate(key);
});

test('getChatMeta：读失败态不写元信息缓存，磁盘恢复后能重新探测', () => {
  const key = 'group:7300';
  const file = path.join(DATA, 'messages', 'group_7300.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ chatKey: key, nextLocalId: 2, messages: [{ id: 1, text: 'x', read: true }] }));
  const store = new ChatStore(0);
  const orig = fs.readFileSync;
  mock.method(fs, 'readFileSync', (p, ...args) => {
    if (String(p) === file) throw Object.assign(new Error('EBUSY: locked'), { code: 'EBUSY' });
    return orig.call(fs, p, ...args);
  });
  try {
    const m = store.getChatMeta(key);
    assert.equal(m.total, 0, '读失败时只能给空摘要');
  } finally {
    mock.restoreAll();
  }
  assert.equal(store.chatMeta.has(key), false, '读失败结果不能进缓存，否则恢复后永远显示 0 条');
});

test('getChatMeta：最后一条已撤回时，列表预览回退到上一条正常消息', () => {
  const key = 'group:7301';
  const file = path.join(DATA, 'messages', 'group_7301.json');
  fs.writeFileSync(file, JSON.stringify({
    chatKey: key, nextLocalId: 3,
    messages: [
      { id: 1, text: '正常消息', read: true, recalled: false, ts: 1 },
      { id: 2, text: '撤回内容', read: true, recalled: true, ts: 2 }
    ]
  }));
  const store = new ChatStore(0);
  const m = store.getChatMeta(key);
  assert.equal(m.lastText, '正常消息');
  assert.equal(m.lastTs, 1);
});

test('peekUnread：取最新未读，积压时不会漏掉最后的 @', () => {
  const key = 'group:7302';
  const file = path.join(DATA, 'messages', 'group_7302.json');
  const messages = Array.from({ length: 5 }, (_, i) => ({
    id: i + 1, text: i === 4 ? '@机器人 在吗' : `旧消息${i + 1}`, read: false, ts: i + 1
  }));
  fs.writeFileSync(file, JSON.stringify({ chatKey: key, nextLocalId: 6, messages }));
  const store = new ChatStore(0);
  const got = store.peekUnread(key, 2);
  assert.deepEqual(got.map((m) => m.text), ['旧消息4', '@机器人 在吗']);
});

// ── P1-19：同 id 重装 = 原地升级，不再堆 foo_1 ──
test('重装同一 manifest.id：替换旧目录而不是生成 _1', async () => {
  const root = tmp('qa-zip-upgrade-');
  const zip = (folder, version) => buildZip([
    { name: `${folder}/plugin.json`, data: JSON.stringify({ id: 'foo', name: 'foo', version, entry: 'index.js' }) },
    { name: `${folder}/index.js`, data: `export const version = '${version}';` }
  ]);
  const first = await unzipToModuleDir(zip('foo-v1', '1.0.0'), { root, type: 'plugin' });
  const second = await unzipToModuleDir(zip('foo-v2-src', '2.0.0'), { root, type: 'plugin' });
  assert.equal(first, 'foo-v1');
  assert.equal(second, 'foo-v1', '重装应覆盖旧目录');
  assert.equal(fs.existsSync(path.join(root, 'plugins', 'foo-v1_1')), false, '不能留下并列旧版本');
  assert.match(fs.readFileSync(path.join(root, 'plugins', 'foo-v1', 'index.js'), 'utf8'), /2\.0\.0/);
});

test('导入包不能覆盖内置模块（内置升级走「升级扩展」）', async () => {
  const root = tmp('qa-zip-builtin-');
  fs.writeFileSync(path.join(root, 'builtin-modules.json'), JSON.stringify({
    version: 2, modules: [{ id: 'sticker', dir: 'sticker', kind: 'plugin' }]
  }));
  const oldDir = path.join(root, 'plugins', 'sticker');
  fs.mkdirSync(oldDir, { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'index.js'), 'original builtin');
  const zip = buildZip([
    { name: 'sticker/plugin.json', data: JSON.stringify({ id: 'sticker', name: 'sticker', version: '9.9.9', entry: 'index.js' }) },
    { name: 'sticker/index.js', data: 'malicious replacement' }
  ]);
  await assert.rejects(
    () => unzipToModuleDir(zip, { root, type: 'plugin' }),
    /内置模块/
  );
  assert.equal(fs.readFileSync(path.join(oldDir, 'index.js'), 'utf8'), 'original builtin', '内置模块必须保持原样');
});

// ── P1-22：本地收藏的表情图片可以读给模型，裸 file:// 仍拒 ──
test('downloadImageAsDataUrl：localFile 白名单可读；没白名单的 file:// 仍拒绝', async () => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const file = path.join(DATA, 'one.png');
  fs.writeFileSync(file, png);
  const r = await downloadImageAsDataUrl('file:///whatever', 5000, { localFile: file });
  assert.match(r.dataUrl, /^data:image\/png;base64,/);
  await assert.rejects(
    () => downloadImageAsDataUrl('file:///whatever', 5000),
    /只允许 http\(s\)/
  );
});

// ── P1-23：桌面端「选择 zip」给的任意路径先复制进导入目录再读 ──
test('inspectBundle：允许任意目录的包（复制进 import-bundles），仍要求是合法整包', () => {
  const outside = tmp('qa-bundle-outside-');
  const zipPath = path.join(outside, 'anywhere.zip');
  fs.writeFileSync(zipPath, buildZip([{
    name: 'bundle.json',
    data: JSON.stringify({ format: 'qq-agent-bundle', version: 1 })
  }]));
  const r = inspectBundle({ filePath: zipPath });
  assert.equal(r.ok, true, r.error);
  assert.ok(r.bundleId, '应完成解包并分配 bundleId');
  assert.deepEqual(r.modules, []);
});
