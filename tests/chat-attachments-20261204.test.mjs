// 2026-12-04：桌宠对话附件批次里混有过期文件时，不能静默丢掉过期项。
// 旧实现 filter 后只看"是否还剩至少一个"，剩下的非空让整次发送仍算成功，
// 渲染层随后清空全部附件 —— 用户不知道有文件根本没发出去。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { partitionPickedFiles } from '../electron/chat-attachments.js';

const picked = new Set(['C:/tmp/ok.png']);
const isPicked = (p) => picked.has(p);

test('混合批次：通过项与被拒项分开返回，被拒项不会被静默吞掉', () => {
  const r = partitionPickedFiles([
    { path: 'C:/tmp/ok.png', name: 'ok.png' },
    { path: 'C:/tmp/expired.png', name: 'expired.png' }
  ], isPicked);
  assert.deepEqual(r.files.map((f) => f.name), ['ok.png']);
  assert.deepEqual(r.rejected.map((f) => f.name), ['expired.png']);
});

test('全部通过 / 全部被拒 / 空输入', () => {
  assert.equal(partitionPickedFiles([{ path: 'C:/tmp/ok.png' }], isPicked).rejected.length, 0);
  const allBad = partitionPickedFiles([{ path: 'C:/tmp/a' }, { path: 'C:/tmp/b' }], isPicked);
  assert.equal(allBad.files.length, 0);
  assert.equal(allBad.rejected.length, 2);
  assert.deepEqual(partitionPickedFiles(null, isPicked), { files: [], rejected: [] });
});

test('缺少 path / 非对象项被跳过，不会把整批弄崩', () => {
  const r = partitionPickedFiles([null, {}, { path: '' }, { path: 'C:/tmp/ok.png' }], isPicked);
  assert.deepEqual(r.files.map((f) => f.path), ['C:/tmp/ok.png']);
  assert.equal(r.rejected.length, 0);
});
