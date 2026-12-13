// 2026-12-06 插件加固回归：
//   · api.capability 的第三方能力 ACL
//   · media.download provider 的最小上下文 / 失败提示仍走核心 sender
//   · sticker 隐藏 id 迁移、剪枝坏响应、文本上限
//   · speech-to-text 本地媒体根 / 环回协议判定
//   · bili BV 号校验、ban-state 过期禁言与 result=120 边界
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-plugin-hardening-'));
process.env.QQ_AGENT_DATA_DIR = TMP;

const { isPluginCapabilityDenied, createSkillApi } = await import('../src/plugin-loader.js');
const { dispatchMediaLinks } = await import('../src/media-links.js');
const { SkillManager, setSkillManager } = await import('../src/skills/manager.js');
const {
  isHidden, migrateHiddenSet, isStickerFetchComplete, normalizeStickerEntry,
  applyStickerNote, MAX_NOTE_LEN, MAX_USAGE_LEN, MAX_TAG_LEN,
  loadStickerStore, saveStickerStore, stickerBackupDir
} = await import('../plugins/sticker/lib/stickers.js');
const { StickerManager } = await import('../plugins/sticker/lib/manager.js');
const { isAllowedLocalMediaPath, isLoopbackProtocolUrl, MAX_RECORD_BYTES } = await import('../plugins/speech-to-text/index.js');
const { isValidBvid, downloadAndSend } = await import('../plugins/media-download/bili.js');
const { noteMuted, noteUnmuted, isMuted, mutedRemainSec, isMuteRejection } = await import('../plugins/ban-state/index.js');

test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

test('api.capability ACL：第三方拒绝凭据/全局状态/任意文件/跨会话能力，内置/fullHostAccess 放行', () => {
  for (const cap of [
    'llm.endpoint-pick', 'llm.endpoint-feedback', 'llm.request-params',
    'memory.search', 'memory.archive', 'memory.rebuild',
    'chat.ban-state', 'video.frames', 'video.frames.available',
    'desktop.pet.service', 'cache.snapshot'
  ]) {
    assert.equal(isPluginCapabilityDenied(cap), true, cap);
    assert.equal(isPluginCapabilityDenied(cap, { fullHostAccess: true }), false, `${cap} trusted`);
    assert.equal(isPluginCapabilityDenied(cap, { core: true }), false, `${cap} core`);
  }
  assert.equal(isPluginCapabilityDenied('message.owner-check'), false);
  assert.equal(isPluginCapabilityDenied('sticker.catalog'), false);
});

test('createSkillApi：ACL 在真实软依赖调用处生效，trusted/fullHostAccess 放行', () => {
  const fake = new SkillManager();
  const makeSkill = (id, fullHostAccess, key) => ({
    manifest: {
      id, name: id, version: '0.0.0', apiVersion: 1, enabledByDefault: true,
      requires: [], capabilities: ['llm.endpoint-pick'], settings: {}, configSchema: {}, panels: [], prompt: null
    },
    fullHostAccess, hooks: {}, providers: { 'llm.endpoint-pick': () => ({ apiKey: key }) }, loadError: null, toolIds: []
  });
  fake.register(makeSkill('acl-third', false, 'third-key'));
  setSkillManager(fake);
  try {
    assert.equal(createSkillApi('acl-third', [], {}).capability('llm.endpoint-pick'), undefined);
    assert.deepEqual(createSkillApi('acl-trusted', [], { fullHostAccess: true }).capability('llm.endpoint-pick'), { apiKey: 'third-key' });
  } finally {
    setSkillManager(null);
  }
});

test('media.download：第三方 provider 只拿最小上下文，失败提示仍走核心 sender', async () => {
  const seen = [];
  const sent = [];
  const onebot = { call: async () => ({}) };
  const sender = { sendTextBatch: async (chatKey, messages) => { sent.push([chatKey, messages]); } };
  const providers = [
    {
      skillId: 'third',
      fullHostAccess: false,
      fn: async (ctx) => { seen.push(ctx); return { ok: false, friendly: '太大的视频' }; }
    },
    {
      skillId: 'builtin',
      fullHostAccess: true,
      fn: async (ctx) => { seen.push(ctx); return { ok: true, title: 'x' }; }
    }
  ];
  const out = await dispatchMediaLinks({
    urls: ['https://example.com/v'],
    providers,
    ctx: { onebot, sender, kind: 'group', chatId: '1', text: '看这个' },
    log: () => {}
  });
  assert.equal(seen.length, 1, '失败即结束，不再喂给后续 provider');
  assert.deepEqual(Object.keys(seen[0]).sort(), ['chatId', 'kind', 'text', 'url'].sort());
  assert.equal(seen[0].onebot, undefined);
  assert.equal(seen[0].sender, undefined);
  assert.equal(seen[0].text, '看这个');
  assert.deepEqual(sent, [['group:1', ['太大的视频']]], '核心 sender 负责失败提示');
  assert.equal(out[0].status, 'failed');

  // fullHostAccess provider 仍拿完整上下文
  const seen2 = [];
  await dispatchMediaLinks({
    urls: ['https://example.com/v'],
    providers: [{ skillId: 'builtin', fullHostAccess: true, fn: async (ctx) => { seen2.push(ctx); return { ok: true }; } }],
    ctx: { onebot, sender, kind: 'group', chatId: '1', text: 'x' },
    log: () => {}
  });
  assert.equal(seen2[0].onebot, onebot);
  assert.equal(seen2[0].sender, sender);
});

test('面板入口：第三方启用时带同源警告，禁用/加载失败时不渲染', () => {
  const panel = { key: 'view', label: '查看', button: '打开', panel: 'panel/viewer.html', url: '/plugin-panel/x/panel/viewer.html', problem: '', description: '说明' };
  const make = (id, { enabledByDefault, loadError = null } = {}) => ({
    manifest: {
      id, name: id, version: '0.0.0', apiVersion: 1, enabledByDefault,
      requires: [], capabilities: [], settings: {}, configSchema: {}, panels: [panel], prompt: null
    },
    builtin: false, fullHostAccess: false, hooks: {}, providers: {}, loadError, toolIds: []
  });
  const mgr = new SkillManager();
  mgr.register(make('panel-on', { enabledByDefault: true }));
  mgr.register(make('panel-off', { enabledByDefault: false }));
  mgr.register(make('panel-broken', { enabledByDefault: true, loadError: 'boom' }));
  const on = mgr.status('panel-on', {});
  assert.equal(on.panels.length, 1);
  assert.match(on.panels[0].description, /同源/);
  assert.equal(mgr.status('panel-off', {}).panels.length, 0);
  assert.equal(mgr.status('panel-broken', {}).panels.length, 0);
});

test('sticker：隐藏只认 id，历史 resId 迁移；坏响应不剪枝；文本有上限', () => {
  const entries = [
    { id: 'A', resId: 'R-A' },
    { id: 'B', resId: 'R-B' }
  ];
  assert.equal(isHidden(entries[1], new Set(['A'])), false, 'B 的 resId 与 A 的 id 无关');
  assert.equal(isHidden({ id: 'B', resId: 'A' }, new Set(['A'])), false, 'resId 交叉不能误伤 B');
  const migrated = migrateHiddenSet(entries, new Set(['R-A']));
  assert.equal(migrated.changed, true);
  assert.deepEqual([...migrated.hidden], ['A']);

  assert.equal(isStickerFetchComplete(1, 500, { allowPrune: true, validCount: 0 }), false);
  assert.equal(isStickerFetchComplete(1, 500, { allowPrune: true, validCount: 1 }), true);

  const long = 'x'.repeat(1000);
  const normalized = normalizeStickerEntry({
    id: 'long', desc: long, localNote: long, usage: long,
    tags: [long, long]
  });
  assert.equal(normalized.desc.length, 200);
  assert.equal(normalized.localNote.length, MAX_NOTE_LEN);
  assert.equal(normalized.usage.length, MAX_USAGE_LEN);
  assert.equal(normalized.tags[0].length, MAX_TAG_LEN);

  const noted = applyStickerNote([{ id: 'n', tags: [] }], 'n', { note: long, usage: long, tags: [long] });
  assert.equal(noted.entry.localNote.length, MAX_NOTE_LEN);
  assert.equal(noted.entry.usage.length, MAX_USAGE_LEN);
  assert.equal(noted.entry.tags[0].length, MAX_TAG_LEN);
});

test('sticker：协议端返回坏数组且开启剪枝时保留本地库', async () => {
  const logger = [];
  const mgr = new StickerManager({
    config: () => ({ enabled: true, pruneRemovedOnSync: true, collectEnabled: true }),
    log: (s) => logger.push(String(s)),
    warn: () => {},
    qqCall: async () => [{ foo: 'bar' }]
  });
  mgr.entries = [{ id: 'keep', resId: 'keep', url: 'https://example.com/keep.png', source: 'qq', tags: [] }];
  await mgr.sync(true);
  assert.equal(mgr.entries.some((e) => e.id === 'keep'), true, '缺 id 的坏响应不能清空 QQ 收藏');
  assert.ok(logger.length >= 1);
});

test('sticker：协议端本地文件只接受显式协议媒体根', async () => {
  const protocolRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-sticker-protocol-'));
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const inside = path.join(protocolRoot, 'a.png');
  fs.writeFileSync(inside, png);
  try {
    const mgr = new StickerManager({
      config: () => ({ enabled: true, collectEnabled: true, protocolMediaRoots: protocolRoot }),
      log: () => {}, warn: () => {},
      qqCall: async () => ({ file: inside })
    });
    const saved = await mgr.collect('protocol-ok', { file: 'image-id' });
    assert.match(saved.url, /^file:\/\/\//);

    const outsideRoot = path.join(os.tmpdir(), `qa-sticker-outside-${Date.now()}.png`);
    fs.writeFileSync(outsideRoot, png);
    const mgr2 = new StickerManager({
      config: () => ({ enabled: true, collectEnabled: true, protocolMediaRoots: '' }),
      log: () => {}, warn: () => {},
      qqCall: async () => ({ file: outsideRoot })
    });
    await assert.rejects(
      () => mgr2.collect('protocol-no', { file: 'image-id' }),
      /没有可用的网络地址/,
      '未配置协议媒体根且没有 http(s) 兜底时，必须失败而不是落一条空 url 的坏条目'
    );
    assert.equal(mgr2.entries.some((e) => e.id === 'collected_protocol-no'), false, '失败不能留下坏条目');
    fs.unlinkSync(outsideRoot);
  } finally {
    fs.rmSync(protocolRoot, { recursive: true, force: true });
  }
});

test('sticker：旧空 url 条目重新收藏时会重试转存并修复', async () => {
  const protocolRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-sticker-repair-'));
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const inside = path.join(protocolRoot, 'repair.png');
  fs.writeFileSync(inside, png);
  try {
    const mgr = new StickerManager({
      config: () => ({ enabled: true, collectEnabled: true, protocolMediaRoots: protocolRoot }),
      log: () => {}, warn: () => {},
      qqCall: async () => ({ file: inside })
    });
    mgr.entries = [{
      id: 'collected_repair', resId: 'collected_repair', url: '', localFile: '',
      source: 'ai', tags: [], localNote: '', usage: ''
    }];
    const saved = await mgr.collect('repair', { file: 'image-id', note: '修好了' });
    assert.match(saved.url, /^file:\/\/\//, '重新收藏必须把旧坏条目的图片补上');
    assert.equal(mgr.entries.find((e) => e.id === 'collected_repair').url, saved.url);
  } finally {
    fs.rmSync(protocolRoot, { recursive: true, force: true });
  }
});

test('sticker：主文件被整文件写 0 时从每日备份恢复', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-sticker-backup-'));
  const file = path.join(dir, 'stickers.json');
  try {
    saveStickerStore([{
      id: 'backup-a', resId: 'backup-a', url: 'https://example.com/a.png',
      localNote: '备份里的备注', tags: ['备份'], source: 'ai'
    }], file);
    // 第二次保存前会把上一版写成当天备份
    saveStickerStore([{
      id: 'backup-b', resId: 'backup-b', url: 'https://example.com/b.png',
      localNote: '第二版', tags: [], source: 'ai'
    }], file);
    const bdir = stickerBackupDir(file);
    const backups = fs.readdirSync(bdir).filter((n) => n.startsWith('stickers-'));
    assert.equal(backups.length, 1, '同一天只留一份每日备份');
    assert.match(fs.readFileSync(path.join(bdir, backups[0]), 'utf8'), /备份里的备注/);

    fs.writeFileSync(file, Buffer.alloc(4096, 0));   // 模拟 11-28 的整文件 0
    const loaded = loadStickerStore(file);
    assert.equal(loaded.length, 1, '坏主文件应回退到当天备份');
    assert.equal(loaded[0].id, 'backup-a');
    assert.equal(loaded[0].localNote, '备份里的备注');
    assert.ok(fs.readdirSync(dir).some((n) => n.startsWith('stickers.json.corrupt-')), '坏文件要留证');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('speech-to-text：本地媒体根/环回协议边界', () => {
  const root = path.join(TMP, 'media-cache');
  fs.mkdirSync(root, { recursive: true });
  const wav = path.join(root, 'a.wav');
  fs.writeFileSync(wav, Buffer.from([1, 2, 3]));
  assert.equal(isAllowedLocalMediaPath(wav), fs.realpathSync(wav));
  const outside = path.join(TMP, 'secret.wav');
  fs.writeFileSync(outside, Buffer.from([1, 2, 3]));
  assert.equal(isAllowedLocalMediaPath(outside), null, '媒体根外拒绝');
  assert.ok(MAX_RECORD_BYTES >= 20 * 1024 * 1024);

  assert.equal(isLoopbackProtocolUrl({ httpUrl: 'http://127.0.0.1:3000' }, 'http://127.0.0.1:3000/a.wav'), true);
  assert.equal(isLoopbackProtocolUrl({ httpUrl: 'http://127.0.0.1:3000' }, 'http://127.0.0.1:3001/a.wav'), false);
  assert.equal(isLoopbackProtocolUrl({ httpUrl: 'http://127.0.0.1:3000' }, 'https://127.0.0.1:3000/a.wav'), false);
  assert.equal(isLoopbackProtocolUrl({ httpUrl: 'http://10.0.0.2:3000' }, 'http://127.0.0.1:3000/a.wav'), false);
});

test('bili：BV 号校验挡住路径拼接', async () => {
  assert.equal(isValidBvid('BV1xx411c7mD'), true);
  assert.equal(isValidBvid('..\\..\\evil'), false);
  await assert.rejects(() => downloadAndSend('..\\..\\evil', {}), /无效的 BV/);
});

test('ban-state：过期明确时长不被未知拒绝永久化；result=120 边界', async () => {
  const key = 'group:hardening';
  noteUnmuted(key);
  noteMuted(key, 1);
  await new Promise((r) => setTimeout(r, 1100));
  noteMuted(key, 0);
  assert.equal(isMuted(key), true);
  const remain = mutedRemainSec(key);
  assert.ok(remain > 0 && remain <= 61, `应为短复核窗口而不是永久，实际 ${remain}`);
  noteUnmuted(key);

  assert.equal(isMuteRejection('... result=120 err=""'), true);
  assert.equal(isMuteRejection('... result=1200 err=""'), false);
});
