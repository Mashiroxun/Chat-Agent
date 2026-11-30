// 2026-11-28：用量缓存的价格指纹只能随“计价输入”变化。
// 旧实现取整份 config.json 的 mtime/size，任何设置保存都会清空归档+行缓存，
// 触发整页重扫（“用量页卡住”）。这里锁住新口径。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-price-sig-'));
process.env.QQ_AGENT_DATA_DIR = TMP;
fs.writeFileSync(path.join(TMP, 'config.json'), JSON.stringify({ version: 1 }), 'utf8');

const { updateConfig } = await import('../src/config.js');
const { priceSignature } = await import('../src/usage-stats.js');

after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('改与计价无关的设置不改变价格指纹', () => {
  const before = priceSignature();
  updateConfig({ persona: { botName: '新名字' } });
  updateConfig({ store: { keepSessionFiles: 123 } });
  assert.equal(priceSignature(), before, '设置保存不应让用量缓存失效');
});

test('改自定义单价必须改变价格指纹', () => {
  const before = priceSignature();
  updateConfig({ api: { modelPrices: { __replace__: { 'demo-model': { in: 1, out: 2 } } } } });
  const after = priceSignature();
  assert.notEqual(after, before, '改价必须让缓存失效');
  assert.match(after, /demo-model/);
});
