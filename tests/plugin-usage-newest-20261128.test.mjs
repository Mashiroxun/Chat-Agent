// 2026-11-28：会话文件超过 maxFiles 时，插件用量必须保留“最新”的那批，
// 而不是 readdir 顺序里的最早那批（否则今天/7 天统计几乎为空）。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-plugin-usage-'));
process.env.QQ_AGENT_DATA_DIR = TMP;
const dir = path.join(TMP, 'sessions');
fs.mkdirSync(dir, { recursive: true });

const now = Date.now();
const oldId = `${new Date(now - 5 * 86400000).getTime().toString(36)}-old`;
const newId = `${new Date(now - 60_000).getTime().toString(36)}-new`;
fs.writeFileSync(path.join(dir, `${oldId}.json`), JSON.stringify({
  startedAt: now - 5 * 86400000, endedAt: now - 5 * 86400000,
  messages: [{ toolCall: { name: 'old__tool', result: 'x' } }]
}), 'utf8');
fs.writeFileSync(path.join(dir, `${newId}.json`), JSON.stringify({
  startedAt: now - 60_000, endedAt: now - 60_000,
  messages: [{ toolCall: { name: 'new__tool', result: 'y' } }]
}), 'utf8');

const { collectToolUsage } = await import('../src/plugin-usage.js');

after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('maxFiles 截断时先保留最新会话', () => {
  const r = collectToolUsage({ since: now - 3600_000, maxFiles: 1 });
  assert.equal(r.sessions, 1);
  assert.deepEqual([...r.tools.keys()], ['new__tool']);
});
