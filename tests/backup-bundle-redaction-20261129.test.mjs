// 2026-11-29（BACKUP-1/2/3）真实行为回归：整包导出→导入回环。
// BACKUP-1：同一包 inspect 两次、导入两次 → 第二次统计不翻倍（bundle.json 稳定指纹）
// BACKUP-2：脱敏文件名（group_anon_<hash>）能被接收端 scan + applyImport 正确导入
// BACKUP-3：inspect 返回的 manifest 保留 truncated 字段
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqa-bundleep-'));

process.env.QQ_AGENT_DATA_DIR = TMP;   // 必须早于 import bundle.js / migrate.js（DATA_DIR 模块常量）
const { exportBundle, inspectBundle, dataDirOf, discardBundle } = await import('../src/bundle.js');
const { applyImport } = await import('../src/migrate.js');

function w(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj), 'utf8');
}
const msg = (mid, text) => ({ mid, ts: 1700000000000 + mid, senderId: '2000000002', senderName: '张三', text, self: false, read: true, media: [] });

function teardown() { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } }

test('BACKUP-2：脱敏整包导出后，接收端 scan 识别并用脱敏 chatKey 导入消息+印象', async () => {
  const chatKey = 'group:1000000001';
  w(path.join(TMP, 'messages', 'group_1000000001.json'), {
    chatKey, nextLocalId: 2, messages: [msg(55550001, '你好')]
  });
  w(path.join(TMP, 'memory', 'group_1000000001', '2000000002.json'), {
    impressions: [{ content: '喜欢打篮球', userId: '2000000002', createdAt: 1700000000000 }],
    updatedAt: 1700000000000, lastConsolidatedAt: 0
  });

  const ex = exportBundle({ data: ['messages', 'memory'], note: '回归测试' });
  assert.equal(ex.ok, true, '导出应成功');
  // 源数据移走，模拟接收端空实例
  fs.rmSync(path.join(TMP, 'messages'), { recursive: true, force: true });
  fs.rmSync(path.join(TMP, 'memory'), { recursive: true, force: true });

  const ins = inspectBundle({ filePath: ex.file });
  assert.equal(ins.ok, true, 'inspect 应成功');
  // ① scan 必须识别出脱敏后的 chatKey（关键：此前正则只认纯数字，这里为 0）
  assert.equal(ins.scan.messages.length, 1, '脱敏会话应被识别');
  const redactedKey = ins.scan.messages[0].chatKey;
  assert.ok(/^group:anon_[0-9a-f]+$/.test(redactedKey), `chatKey 应为脱敏形式，实际 ${redactedKey}`);
  assert.equal(ins.scan.memory.available, true, '脱敏印象应被识别');

  // ② 用 scan 给出的（脱敏）chatKey 导入 —— 与真实 UI 从 inspect 勾选的口径一致
  const rep = await applyImport(dataDirOf(ins.bundleId), {
    messages: { chatKeys: [redactedKey], strategy: 'merge' }, memory: true
  }, {});
  assert.equal(rep.ok, true, '导入应成功');
  assert.equal(rep.messages.length, 1, '消息会话应被导入');
  assert.equal(rep.messages[0].ok, true, '该会话导入应成功');
  assert.equal(rep.memory.chats, 1, '印象会话应被导入');
  // ③ 目标文件确实落盘（脱敏文件名）
  const safe = redactedKey.replace(/[^a-z0-9_]/gi, '_');
  assert.equal(fs.existsSync(path.join(TMP, 'messages', `${safe}.json`)), true, '脱敏会话文件应落盘');
  discardBundle(ins.bundleId);
});

test('BACKUP-1：同一 zip inspect 两次导入两次，第二次统计不翻倍', async () => {
  // 清空上一测试残留，构造统计源（目标 DATA_DIR 就是 TMP，源文件保留 = 自己导自己场景）
  fs.rmSync(path.join(TMP, 'messages'), { recursive: true, force: true });
  fs.rmSync(path.join(TMP, 'memory'), { recursive: true, force: true });
  // mergeCostGuard 用 chats 求和重算 totalPrompt，fixture 须让 chats 和为 42（与探针一致）
  w(path.join(TMP, 'cost-guard.json'), { day: '2026-11-28', chats: { 'group:10001': 12, 'group:10002': 30 }, totalPrompt: 42, _imports: {} });
  w(path.join(TMP, 'telemetry-totals.json'), { calls: 7, totalTokens: 100, toolCounts: {}, _imports: {} });
  w(path.join(TMP, 'config.json'), { api: { apiKey: 'SECRET' } }); // 不应被打包
  const ex = exportBundle({ data: ['usage'], note: 'dedupe 测试' });
  assert.equal(ex.ok, true);
  const sel = { stats: { costGuard: true, telemetryTotals: true } };
  const ins1 = inspectBundle({ filePath: ex.file });
  const rep1 = await applyImport(dataDirOf(ins1.bundleId), sel, {});
  const after1 = JSON.parse(fs.readFileSync(path.join(TMP, 'cost-guard.json'), 'utf8'));
  const tt1 = JSON.parse(fs.readFileSync(path.join(TMP, 'telemetry-totals.json'), 'utf8'));
  assert.equal(rep1.stats.costGuard.ok, true);
  assert.equal(after1.totalPrompt, 84, '首次导入 42+42');

  // 第二次 inspect（新 bundleId / 新临时目录）+ 导入：必须识别为同源
  const ins2 = inspectBundle({ filePath: ex.file });
  assert.notEqual(ins1.bundleId, ins2.bundleId, '两次 inspect 应生成不同 bundleId');
  const rep2 = await applyImport(dataDirOf(ins2.bundleId), sel, {});
  const after2 = JSON.parse(fs.readFileSync(path.join(TMP, 'cost-guard.json'), 'utf8'));
  const tt2 = JSON.parse(fs.readFileSync(path.join(TMP, 'telemetry-totals.json'), 'utf8'));
  assert.equal(rep2.stats.costGuard.skippedDuplicate, true, '第二次应跳过重复');
  assert.equal(after2.totalPrompt, 84, '统计不应翻倍');
  assert.equal(tt2.calls, tt1.calls, 'telemetry calls 不应翻倍');
  discardBundle(ins1.bundleId);
  discardBundle(ins2.bundleId);
});

test.after(teardown);
