// 2026-11-28：配置处于只读保护（启动时读不出来）时，备注只改了内存，
// 不能对前端报“保存成功”，否则重启后备注悄悄消失。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-note-persist-'));
process.env.QQ_AGENT_DATA_DIR = TMP;

// 让 config.json 变成一个目录：readFileSync 抛 EISDIR → loadConfig 进入降级保护，
// 后续 updateConfig 只改内存、不落盘。
fs.mkdirSync(path.join(TMP, 'config.json'));

const config = await import('../src/config.js');
const { MemoryStore } = await import('../src/memory.js');

after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('备注落盘失败时如实返回 ok:false', () => {
  config.getConfig();   // 触发 loadConfig → 设置写保护
  assert.ok(config.getConfigWriteBlock(), '前置：配置应进入只读保护');

  const store = new MemoryStore();
  const r = store.editMemberImpression('group:1', {
    userId: '2001', name: '小明', note: '这是备注', impressions: ['喜欢猫']
  });
  assert.equal(r.ok, false, '备注没写进配置就不能报成功');
  assert.equal(r.noteSaved, false);
  assert.match(String(r.error), /备注/);
  // 印象本身已经写进成员文件，不能因为备注失败就丢掉
  const fresh = new MemoryStore().query('group:1');
  assert.equal(fresh.memberImpression[0].content, '喜欢猫');
});
