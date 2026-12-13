// 2026-12-04：无 QQ 号的成员记忆文件名碰撞。
// 旧实现把名字里所有非法字符替换成 _：🐱 / 🐶 都落到 _n__.json，a b / a_b 都落到
// _n_a_b.json —— 两个不同的人共用一份文件，印象互相覆盖、名字被后者改掉。
// 新文件名对"被清洗/截断"的名字追加原始值哈希；旧文件身份匹配时仍继续复用。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-mem-file-'));
process.env.QQ_AGENT_DATA_DIR = tmp;
const { MemoryStore } = await import('../src/memory.js');

after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

test('emoji / 空格 / 下划线名字不再合并到同一份文件', () => {
  const store = new MemoryStore();
  store.append('group:coll', 'memberImpression', '猫很可爱', { target: '🐱' });
  store.append('group:coll', 'memberImpression', '狗很吵', { target: '🐶' });
  store.append('group:coll', 'memberImpression', '爱吃鱼', { target: 'a b' });
  store.append('group:coll', 'memberImpression', '怕水', { target: 'a_b' });

  const members = store.members('group:coll');
  assert.equal(members.length, 4, `应是 4 个成员，实际 ${members.length}`);
  const byName = new Map(members.map((m) => [m.name, m.impressions.map((e) => e.content)]));
  assert.deepEqual(byName.get('🐱'), ['猫很可爱']);
  assert.deepEqual(byName.get('🐶'), ['狗很吵']);
  assert.deepEqual(byName.get('a b'), ['爱吃鱼']);
  assert.deepEqual(byName.get('a_b'), ['怕水']);
});

test('升级兼容：旧的 _n_a_b.json 属于 a b 时，a_b 另起文件且旧记忆不丢', () => {
  const dir = path.join(tmp, 'memory', 'group_legacy');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '_n_a_b.json'), JSON.stringify({
    userId: '',
    name: 'a b',
    impressions: [{ content: '旧记忆', createdAt: 1 }],
    updatedAt: 1
  }), 'utf8');

  const store = new MemoryStore();
  store.append('group:legacy', 'memberImpression', '新记忆', { target: 'a_b' });
  const members = store.members('group:legacy');
  assert.equal(members.length, 2, '旧成员和新成员必须各占一份');
  const byName = new Map(members.map((m) => [m.name, m.impressions.map((e) => e.content)]));
  assert.deepEqual(byName.get('a b'), ['旧记忆'], '旧文件必须继续可读');
  assert.deepEqual(byName.get('a_b'), ['新记忆']);
});
