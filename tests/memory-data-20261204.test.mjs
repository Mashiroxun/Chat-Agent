// 2026-12-04 记忆数据安全回归：
//   ① 块读取失败不能当"不存在"（会在巩固时覆盖旧块）
//   ② 旧数据导入的文件名规则必须与 MemoryStore 一致（不同无 QQ 成员不能合并）
//   ③ 删除成员/会话失败不能报成功（重启后复活）
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-mem-data-'));
process.env.QQ_AGENT_DATA_DIR = tmp;

const { MemoryStore } = await import('../src/memory.js');
const { applyImport } = await import('../src/migrate.js');
const { LayeredStore } = await import('../plugins/mem-layered/lib/store.js');
const { readJsonStrict } = await import('../plugins/mem-layered/lib/util.js');

after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

test('块读取：不存在 vs 读取失败必须区分', () => {
  const root = path.join(tmp, 'memory-v3');
  const store = new LayeredStore(root);
  const missing = store.readBlockStrict('group:1', 'missing');
  assert.deepEqual({ ok: missing.ok, value: missing.value, missing: missing.missing }, { ok: true, value: null, missing: true });

  const file = store.blockPath('group:1', 'bad');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{ half', 'utf8');
  const bad = store.readBlockStrict('group:1', 'bad');
  assert.equal(bad.ok, false, '坏 JSON 必须报失败，不能当不存在');
  assert.equal(typeof bad.error, 'string');
  assert.equal(readJsonStrict(file).ok, false);
});

test('旧数据导入：🐱 / 🐶 不能合并到同一份成员文件', async () => {
  const src = path.join(tmp, 'legacy-src');
  fs.mkdirSync(path.join(src, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(src, 'memory', 'group_88.json'), JSON.stringify({
    memberImpression: [
      { target: '🐱', content: '猫喜欢鱼', createdAt: 1 },
      { target: '🐶', content: '狗怕水', createdAt: 2 }
    ]
  }), 'utf8');

  const r = await applyImport(src, { memory: true });
  assert.equal(r.ok, true, r.error);
  const members = new MemoryStore().members('group:88');
  assert.equal(members.length, 2, `导入后应有两个成员，实际 ${members.length}`);
  const byName = new Map(members.map((m) => [m.name, m.impressions.map((e) => e.content)]));
  assert.deepEqual(byName.get('🐱'), ['猫喜欢鱼']);
  assert.deepEqual(byName.get('🐶'), ['狗怕水']);
});

test('删除成员：文件删不掉时必须保留内存条目并报失败', () => {
  const store = new MemoryStore();
  const uid = '123456789';
  store.append('group:remove', 'memberImpression', '要保留', { userId: uid, target: '测试' });
  const file = path.join(tmp, 'memory', 'group_remove', `${uid}.json`);
  assert.equal(fs.existsSync(file), true);

  const orig = fs.rmSync;
  fs.rmSync = (target, opts) => {
    if (String(target).endsWith(`${uid}.json`)) { const e = new Error('EBUSY'); e.code = 'EBUSY'; throw e; }
    return orig(target, opts);
  };
  try {
    const r = store.removeMember('group:remove', uid);
    assert.equal(r.ok, false);
    assert.match(r.error, /删除成员记忆失败/);
    assert.ok(store.members('group:remove').some((m) => m.userId === uid), '内存条目必须保留');
    assert.equal(fs.existsSync(file), true, '文件仍应存在，等用户重试');
  } finally {
    fs.rmSync = orig;
  }
});
