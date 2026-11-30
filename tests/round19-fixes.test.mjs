// 2026-11-22 修复回归：
//   · 图片缓存孤儿扫描不再删 index.json / 非缓存文件
//   · store.findByMid / onebot 的 # 前缀归一化
//   · sendImage caption 真正进群
//   · 旧配置缺 contextSliderPos 时按旧档位反推
//   · memory.listChats 对 Dirent 使用 f.name
//   · 全量更新回灌用户数据失败时抛错（让助手回滚/保留 .update-old）
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-r19-'));
process.env.QQ_AGENT_DATA_DIR = TMP;

const { ChatStore } = await import('../src/store.js');
const { MemoryStore } = await import('../src/memory.js');
const { OneBotClient } = await import('../src/onebot.js');
const { cacheIncomingImages } = await import('../src/image-cache.js');
const { setRuntimeConfig, storeConfigForChat } = await import('../src/config.js');
const { applyFullFromStaging } = await import('../electron/self-update-apply.js');

test('图片缓存孤儿扫描：合法的 index.json 和已登记图片不被删除', async () => {
  const dir = path.join(TMP, 'image-cache');
  fs.mkdirSync(dir, { recursive: true });
  const img = 'deadbeefdeadbeef.jpg';
  fs.writeFileSync(path.join(dir, img), 'fake-image');
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(path.join(dir, img), old, old);
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({
    'group:1|1|0': { file: img, contentType: 'image/jpeg', bytes: 10, ts: old.getTime() }
  }, null, 1));
  fs.utimesSync(path.join(dir, 'index.json'), old, old);

  // 私有地址会在 validateImageUrl 阶段快速失败；prune 在下载前同步执行。
  cacheIncomingImages('group:1', '2', [{ kind: 'image', url: 'http://127.0.0.1:1/x.jpg' }]);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(fs.existsSync(path.join(dir, 'index.json')), true, 'index.json 不能被当孤儿删掉');
  assert.equal(fs.existsSync(path.join(dir, img)), true, '已登记图片不能被删');
});

test('store.findByMid 接受 # 前缀', () => {
  const store = new ChatStore();
  store.appendIncoming('group:1', {
    mid: '-12345', ts: Date.now(), senderId: '1', senderName: 'a', text: 'hi'
  });
  assert.equal(store.findByMid('group:1', '#-12345')?.mid, '-12345');
});

test('onebot：reply/at 与 getMsg 接受 # 前缀，sendImage caption 进群', async () => {
  const ob = new OneBotClient({ wsUrl: 'ws://127.0.0.1:1', httpUrl: 'http://127.0.0.1:1', onEvent: () => {} });
  ob.sendSegments = async (kind, id, segments) => ({ kind, id, segments });
  const text = await ob.sendText('group', '1', 'hi', { replyToMessageId: '#123' });
  assert.equal(text.segments[0].type, 'reply');
  assert.equal(text.segments[0].data.id, '123');

  const img = await ob.sendImage('group', '1', 'file:///x.jpg', { caption: '配文' });
  assert.deepEqual(img.segments.map((s) => s.type), ['image', 'text']);
  assert.equal(img.segments[1].data.text, '配文');

  ob.call = async (action, params) => ({ action, params });
  const got = await ob.getMsg('#-456');
  assert.equal(got.action, 'get_msg');
  assert.equal(got.params.message_id, -456);
});

test('旧配置没有 contextSliderPos 时按 contextTier 反推，不再拉满 4 档', () => {
  setRuntimeConfig({ store: { contextTier: 1, randomPercent: 10, unifiedTier: true } });
  const out = storeConfigForChat('group:123');
  assert.equal(out.contextTier, 1);
  assert.equal(out.contextSliderPos, 5);
  assert.equal(out.randomPercent, 0);
});

test('memory.listChats 读取 Dirent.name，不再恒为空', () => {
  fs.mkdirSync(path.join(TMP, 'memory', 'group_123'), { recursive: true });
  const mem = new MemoryStore();
  assert.ok(mem.listChats().includes('group:123'));
});

test('全量更新回灌用户数据失败时抛错，.update-old 保留完整旧数据', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-r19-update-'));
  const rootDir = tmp;
  const staging = path.join(tmp, '.update-staging');
  const backup = path.join(tmp, '.update-old');
  const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

  write(path.join(rootDir, 'QQ Agent.exe'), 'old exe');
  write(path.join(rootDir, 'resources', 'app', 'src', 'app.js'), 'old code');
  write(path.join(rootDir, 'resources', 'app', 'data', 'config.json'), '{"user":true}');
  write(path.join(staging, 'QQ Agent.exe'), 'new exe');
  write(path.join(staging, 'resources', 'app', 'electron', 'main.js'), '// new main');
  write(path.join(staging, 'resources', 'app', 'package.json'), JSON.stringify({ name: 'qq-agent', main: 'electron/main.js' }));

  const originalCopy = fs.copyFileSync;
  mock.method(fs, 'copyFileSync', () => { throw Object.assign(new Error('EPERM: locked'), { code: 'EPERM' }); });
  try {
    assert.throws(
      () => applyFullFromStaging({ staging, rootDir, backupDir: backup }),
      /回灌用户数据失败/
    );
  } finally {
    mock.restoreAll();
    assert.equal(typeof fs.copyFileSync, 'function');
    assert.equal(fs.copyFileSync, originalCopy);
  }
  // 失败时旧数据必须仍在 .update-old；janitor 会依据 ok:false 保留它
  assert.equal(fs.readFileSync(path.join(backup, 'resources', 'app', 'data', 'config.json'), 'utf8'), '{"user":true}');
  fs.rmSync(tmp, { recursive: true, force: true });
});
