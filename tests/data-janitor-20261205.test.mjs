// 2026-12-05 回归：重复的 .corrupt-* 隔离副本只保留最新一份。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-janitor-'));
process.env.QQ_AGENT_DATA_DIR = TMP;
const { dedupeCorruptBackups } = await import('../src/data-janitor.js');

after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

const MSG = path.join(TMP, 'messages');
const MEM = path.join(TMP, 'memory-v3', 'index');

function write(file, text, ageMs) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
  if (ageMs) {
    const t = new Date(Date.now() - ageMs);
    fs.utimesSync(file, t, t);
  }
}

test('dedupeCorruptBackups：同原文件 + 同内容只保留最新一份，dry-run 不删', () => {
  const base = path.join(MSG, 'group_1.json');
  write(base, JSON.stringify({ chatKey: 'group:1', messages: [] }), 3600_000);
  const old = `${base}.corrupt-2026-12-01T00-00-00-000Z`;
  const newer = `${base}.corrupt-2026-12-02T00-00-00-000Z`;
  write(old, '{"same":true}', 7200_000);
  write(newer, '{"same":true}', 3600_000);

  const dry = dedupeCorruptBackups({ root: TMP, dryRun: true, minAgeMs: 0 });
  assert.equal(dry.removed, 1, 'dry-run 应统计出 1 个重复副本');
  assert.equal(fs.existsSync(old), true, 'dry-run 不能删文件');
  assert.equal(fs.existsSync(newer), true);

  const r = dedupeCorruptBackups({ root: TMP, minAgeMs: 0 });
  assert.equal(r.removed, 1);
  assert.equal(fs.existsSync(old), false, '旧副本应被删');
  assert.equal(fs.existsSync(newer), true, '最新副本必须保留');
  assert.equal(fs.existsSync(base), true, '有效文件不能被碰');
});

test('dedupeCorruptBackups：内容不同 / 不同原文件之间不互删', () => {
  const a = path.join(MEM, 'group_2.json.corrupt-2026-12-01T00-00-00-000Z');
  const b = path.join(MEM, 'group_2.json.corrupt-2026-12-02T00-00-00-000Z');
  const c = path.join(MEM, 'group_3.json.corrupt-2026-12-01T00-00-00-000Z');
  write(a, '{"v":1}', 7200_000);
  write(b, '{"v":2}', 3600_000);
  write(c, '{"v":1}', 7200_000);

  const r = dedupeCorruptBackups({ root: TMP, minAgeMs: 0 });
  assert.equal(r.removed, 0, '内容不同或原文件不同时不应删除');
  assert.equal(fs.existsSync(a), true);
  assert.equal(fs.existsSync(b), true);
  assert.equal(fs.existsSync(c), true);
});
