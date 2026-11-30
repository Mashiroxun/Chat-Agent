// 2026-11-29（BACKUP-4）真实行为回归：导入 await 窗口内，另一次 inspect 触发的
// pruneImportRoot 不得删掉正在读取的源解包目录。走真实 bundle.js + migrate.js。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqa-prune-'));
process.env.QQ_AGENT_DATA_DIR = TMP;   // 必须早于 import（DATA_DIR 模块常量）

const { exportBundle, inspectBundle, dataDirOf } = await import('../src/bundle.js');
const { applyImport } = await import('../src/migrate.js');

test('BACKUP-4：导入进行中 inspect 触发 prune，正在读取的源目录不被删、导入完整', async () => {
  const importRoot = path.join(TMP, 'import-bundles');
  fs.mkdirSync(importRoot, { recursive: true });
  const ids = [];
  const base = Date.now() - 10000;
  // 造 5 个解包区，最旧的作为受害者（prune 默认保留最近 5 个，第 6 个进来时会删它）
  for (let i = 0; i < 5; i += 1) {
    const id = `20261129-000000-000${i}`;
    const dataDir = path.join(importRoot, id, 'data');
    fs.mkdirSync(path.join(dataDir, 'messages'), { recursive: true });
    for (const n of [1, 2]) {
      fs.writeFileSync(path.join(dataDir, 'messages', `group_10000000${n}.json`), JSON.stringify({
        chatKey: `group:10000000${n}`, nextLocalId: 2,
        messages: [{ mid: 70000000 + n, ts: 1700000000000 + n, senderId: '2000000002', text: `消息${n}` }]
      }));
    }
    const t = new Date(base + i * 1000);
    fs.utimesSync(path.join(importRoot, id), t, t);
    ids.push(id);
  }
  const victim = ids[0];

  // 一个 trigger 包（让 inspect 走完整流程触发 prune）
  fs.writeFileSync(path.join(TMP, 'cost-guard.json'), JSON.stringify({ day: '2026-11-29', chats: {}, totalPrompt: 0 }));
  const ex = exportBundle({ data: ['usage'], note: 'prune trigger' });
  assert.equal(ex.ok, true);

  // 让第一个会话的 rebuildChat 卡住，制造 await 窗口
  let entered, release;
  const gateEntered = new Promise((r) => { entered = r; });
  const gateRelease = new Promise((r) => { release = r; });
  const hooks = { rebuildChat: async () => { entered(); await gateRelease; return { mode: 'test', added: 0 }; } };

  const importP = applyImport(dataDirOf(victim), {
    messages: { chatKeys: ['group:100000001', 'group:100000002'], strategy: 'merge' }
  }, hooks);

  await Promise.race([gateEntered, new Promise((_, rej) => setTimeout(() => rej(new Error('hook 未进入')), 3000))]);
  // 关键交错：此刻另一次 inspect 解包第 6 个区 → prune 会清最旧的 victim
  inspectBundle({ filePath: ex.file });
  assert.equal(fs.existsSync(dataDirOf(victim)), true, '正在导入的源目录不得被 prune 删除');

  release();
  const rep = await importP;
  assert.equal(rep.ok, true, '导入应完整成功，不是部分失败');
  assert.equal(rep.messages.length, 2, '两个会话都应被导入');
  assert.ok(rep.messages.every((m) => m.ok), '不能有「源文件读取失败」');
});

test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });
