// 2026-12-06 审计修复回归：更新锁/时钟回拨、迁移真实路径/重建/回滚、记忆读取边界。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-audit-fixes-'));
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });
process.env.QQ_AGENT_DATA_DIR = DATA;

const {
  createSelfUpdateService, claimApplyLock, clearApplyLock, isApplyLockLive,
  writeHelperLock, clearHelperLock, isHelperLive
} = await import('../src/self-update.js');
const { scanSource, applyImport, rollbackImport } = await import('../src/migrate.js');
const { MemoryStore } = await import('../src/memory.js');

after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

function makeService(appDir) {
  return createSelfUpdateService({
    appDir,
    log: () => {},
    getConfig: () => ({
      update: {
        releaseApi: 'http://127.0.0.1:9/api',
        checkUrl: 'http://127.0.0.1:9/version.json'
      }
    }),
    localVersion: () => '0.4.9.3',
    compareSemver: () => 1
  });
}

async function liveChild() {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
    stdio: 'ignore', windowsHide: true
  });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  return { pid: child.pid, kill: () => { try { child.kill(); } catch { /* ignore */ } } };
}

test('apply/cancel：另一个实例持有安装根更新锁时拒绝，不清共享 staging', async () => {
  const root = path.join(TMP, 'lock-root');
  fs.mkdirSync(path.join(root, '.update-staging'), { recursive: true });
  fs.writeFileSync(path.join(root, '.update-staging', 'sentinel'), 'keep', 'utf8');
  const live = await liveChild();
  try {
    assert.equal(claimApplyLock(root, live.pid, 'other-instance').ok, true);
    assert.equal(isApplyLockLive(root), true);
    const svc = makeService(root);
    const r = await svc.apply();
    assert.equal(r.ok, false);
    assert.match(r.error, /另一个实例/);
    assert.ok(fs.existsSync(path.join(root, '.update-staging', 'sentinel')), '不能清别的实例 staging');
    const c = svc.cancel();
    assert.equal(c.ok, false);
    assert.match(c.error, /另一个实例/);
  } finally {
    clearApplyLock(root);
    live.kill();
  }
});

test('助手锁：未来心跳（时钟回拨）仍判活，不能让第二个助手进来', async () => {
  const root = path.join(TMP, 'clock-root');
  fs.mkdirSync(root, { recursive: true });
  const live = await liveChild();
  try {
    writeHelperLock(root, live.pid, { at: Date.now() + 60 * 60 * 1000 });
    assert.equal(isHelperLive(root), true, '未来 at 必须按仍存活处理，不能判过期');
    const svc = makeService(root);
    const r = await svc.apply();
    assert.equal(r.ok, false);
    assert.match(r.error, /已有更新助手/);
  } finally {
    clearHelperLock(root);
    live.kill();
  }
});

test('迁移自导入守卫：junction 指向 DATA_DIR 必须拒绝', () => {
  fs.mkdirSync(path.join(DATA, 'messages'), { recursive: true });
  fs.writeFileSync(path.join(DATA, 'messages', 'group_77.json'), JSON.stringify({
    chatKey: 'group:77', nextLocalId: 1, messages: []
  }), 'utf8');
  const link = path.join(TMP, 'data-junction');
  try {
    fs.symlinkSync(DATA, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    // 无创建 symlink 权限的机器上没必要让整轮测试失败；守卫逻辑本身已有代码级检查。
    return;
  }
  const r = scanSource(link);
  assert.equal(r.ok, false, 'junction 指向 DATA 必须被识别为自导入');
  assert.match(r.error, /自己|包含|源目录/);
});

test('迁移重建失败：有 hook 返回 null 时保留 memory-v3，不执行磁盘重置', async () => {
  const src = path.join(TMP, 'rebuild-src');
  fs.mkdirSync(path.join(DATA, 'messages'), { recursive: true });
  fs.mkdirSync(path.join(DATA, 'memory-v3', 'blocks', 'group_88'), { recursive: true });
  fs.writeFileSync(path.join(DATA, 'memory-v3', 'blocks', 'group_88', 'keep.json'), 'keep', 'utf8');
  fs.mkdirSync(path.join(src, 'messages'), { recursive: true });
  fs.writeFileSync(path.join(DATA, 'messages', 'group_88.json'), JSON.stringify({
    chatKey: 'group:88', nextLocalId: 2, messages: []
  }), 'utf8');
  fs.writeFileSync(path.join(src, 'messages', 'group_88.json'), JSON.stringify({
    chatKey: 'group:88', nextLocalId: 2,
    messages: [{ id: 1, mid: 991, ts: 1700000000000, senderId: '1', text: '外来', read: true }]
  }), 'utf8');
  const r = await applyImport(src, {
    messages: { chatKeys: ['group:88'], strategy: 'merge' }
  }, {
    storeFlush: () => true,
    rebuildChat: async () => null
  });
  assert.equal(r.ok, false, '重建未完成必须如实报失败');
  assert.ok(fs.existsSync(path.join(DATA, 'memory-v3', 'blocks', 'group_88', 'keep.json')),
    'provider 失败时不能删 memory-v3');
});

test('迁移回滚：导入新建且 importedContents 为空的成员文件，保留导入后新增印象', async () => {
  const src = path.join(TMP, 'rollback-src');
  fs.mkdirSync(path.join(src, 'memory', 'group_89'), { recursive: true });
  fs.writeFileSync(path.join(src, 'memory', 'group_89', '123.json'), JSON.stringify({
    userId: '123', name: '甲', impressions: [], updatedAt: 1, lastConsolidatedAt: 0
  }), 'utf8');
  const r = await applyImport(src, { memory: true }, {});
  assert.equal(r.ok, true, JSON.stringify(r));
  const target = path.join(DATA, 'memory', 'group_89', '123.json');
  assert.ok(fs.existsSync(target));
  const cur = JSON.parse(fs.readFileSync(target, 'utf8'));
  cur.impressions.push({ content: '导入后新增', createdAt: Date.now() });
  fs.writeFileSync(target, JSON.stringify(cur), 'utf8');

  const rb = await rollbackImport(r.backupId, {});
  assert.equal(rb.ok, true, JSON.stringify(rb));
  assert.ok(fs.existsSync(target), 'created=true + importedContents=[] 不能 rmSync');
  const after = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.equal(after.impressions.some((e) => e.content === '导入后新增'), true);
});

test('记忆合并：正常无号来源仍按名字合并，并删除对应来源文件', () => {
  const dir = path.join(DATA, 'memory', 'group_91');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '123.json'), JSON.stringify({
    userId: '123', name: '', impressions: [{ content: '原有', createdAt: 1 }]
  }), 'utf8');
  fs.writeFileSync(path.join(dir, '_n_Bob.json'), JSON.stringify({
    name: 'Bob', impressions: [{ content: '来源', createdAt: 2 }]
  }), 'utf8');
  const store = new MemoryStore();
  const r = store.mergeMemberInto('group:91', { userId: '', name: 'Bob' }, '123');
  assert.equal(r.merged, true, JSON.stringify(r));
  const target = JSON.parse(fs.readFileSync(path.join(dir, '123.json'), 'utf8'));
  assert.equal(target.impressions.some((e) => e.content === '来源'), true);
  assert.ok(!fs.existsSync(path.join(dir, '_n_Bob.json')));
});

test('记忆扫描：BOM 可读，null impressions 不拖垮整个会话', () => {
  const dir = path.join(DATA, 'memory', 'group_90');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '_n_alice.json'), '\uFEFF' + JSON.stringify({
    name: 'Alice', impressions: [{ content: 'BOM 记忆', createdAt: 1 }]
  }), 'utf8');
  fs.writeFileSync(path.join(dir, '456.json'), JSON.stringify({
    userId: '456', name: 'Bob', impressions: [null, { content: '坏条目后仍可读', createdAt: 2 }]
  }), 'utf8');
  const store = new MemoryStore();
  assert.doesNotThrow(() => store.members('group:90'));
  const list = store.members('group:90');
  assert.ok(list.some((m) => m.name === 'Alice' && m.impressions.some((e) => e.content === 'BOM 记忆')));
  assert.ok(list.some((m) => m.name === 'Bob' && m.impressions.some((e) => e.content === '坏条目后仍可读')));
  assert.doesNotThrow(() => store.formatForPrompt('group:90'));
});
