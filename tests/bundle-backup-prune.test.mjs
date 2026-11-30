// 2026-11-27：重置备份的清理边界。
//
// 每次重置都会在 data 同级生成 data.backup-<时间戳>。清理必须只动
// “同名数据目录 + .backup- 前缀”的兄弟目录，不能误删别的备份/文件。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { pruneSiblingBackups } from '../src/routes/bundle.js';

function tmpRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-backup-prune-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('备份清理：只保留最近 N 个 data.backup-*，且不碰无关目录/文件', (t) => {
  const parent = tmpRoot(t);
  const data = path.join(parent, 'data');
  fs.mkdirSync(data);
  const backups = [
    'data.backup-20260101-0000',
    'data.backup-20260102-0000',
    'data.backup-20260103-0000',
    'data.backup-20260104-0000',
    'data.backup-20260105-0000'
  ];
  for (const b of backups) fs.mkdirSync(path.join(parent, b));
  fs.mkdirSync(path.join(parent, 'other.backup-20260101-0000'));
  fs.writeFileSync(path.join(parent, 'data.backup-not-a-dir.txt'), 'keep');

  pruneSiblingBackups(data, 3);

  assert.equal(fs.existsSync(path.join(parent, 'data.backup-20260105-0000')), true, '最新保留');
  assert.equal(fs.existsSync(path.join(parent, 'data.backup-20260104-0000')), true, '第二新保留');
  assert.equal(fs.existsSync(path.join(parent, 'data.backup-20260103-0000')), true, '第三新保留');
  assert.equal(fs.existsSync(path.join(parent, 'data.backup-20260102-0000')), false, '更旧的删除');
  assert.equal(fs.existsSync(path.join(parent, 'data.backup-20260101-0000')), false, '最旧删除');
  assert.equal(fs.existsSync(path.join(parent, 'other.backup-20260101-0000')), true, '别的模块备份不动');
  assert.equal(fs.existsSync(path.join(parent, 'data.backup-not-a-dir.txt')), true, '同名普通文件不动');
});

test('备份清理：keep=1 时只留最新一个', (t) => {
  const parent = tmpRoot(t);
  const data = path.join(parent, 'data');
  fs.mkdirSync(data);
  for (const b of ['data.backup-a', 'data.backup-b', 'data.backup-c']) fs.mkdirSync(path.join(parent, b));
  pruneSiblingBackups(data, 1);
  assert.equal(fs.existsSync(path.join(parent, 'data.backup-c')), true);
  assert.equal(fs.existsSync(path.join(parent, 'data.backup-b')), false);
  assert.equal(fs.existsSync(path.join(parent, 'data.backup-a')), false);
});
