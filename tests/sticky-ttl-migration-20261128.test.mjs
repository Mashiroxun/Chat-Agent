// 2026-11-28：旧配置里的 memory.stickyTtlSec=300 是旧默认。
// 如果只在源码把默认改成 1800，deepMerge 仍会保留老配置的 300，长记忆群
// 每 5 分钟翻一次记忆段，命中率就会掉到 70~80%。这里锁住一次性迁移。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-ttl-mig-'));
process.env.QQ_AGENT_DATA_DIR = TMP;
const CONFIG = path.join(TMP, 'config.json');
const write = (memory) => fs.writeFileSync(CONFIG, JSON.stringify({ memory }));

const { loadConfig } = await import('../src/config.js');

test('旧默认 300 → 1800', () => {
  write({ stickyTtlSec: 300 });
  const c = loadConfig();
  assert.equal(c.memory.stickyTtlSec, 1800);
  assert.equal(c.memory.stickyTtlMigrated, true);
});

test('用户自己改过的 600 不动', () => {
  write({ stickyTtlSec: 600 });
  const c = loadConfig();
  assert.equal(c.memory.stickyTtlSec, 600);
  assert.equal(c.memory.stickyTtlMigrated, true);
});

test('已标记的 300 不再迁（用户后来主动改回 300）', () => {
  write({ stickyTtlSec: 300, stickyTtlMigrated: true });
  const c = loadConfig();
  assert.equal(c.memory.stickyTtlSec, 300);
});

test('没有配置文件时默认就是 1800', () => {
  fs.rmSync(CONFIG, { force: true });
  const c = loadConfig();
  assert.equal(c.memory.stickyTtlSec, 1800);
});
