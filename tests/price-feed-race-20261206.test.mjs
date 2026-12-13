// 2026-12-06：远程价格表并发刷新，旧响应不得覆盖新表。
import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-price-race-'));
process.env.QQ_AGENT_DATA_DIR = tmp;

const { refreshPriceFeed, setPriceFeedTestUrl, priceFeedStatus } = await import('../src/price-feed.js');
const { resolveOfficialPrice, setRemotePrices } = await import('../src/model-prices.js');

after(() => {
  mock.restoreAll();
  setPriceFeedTestUrl('');
  try { setRemotePrices({}); } catch { /* ignore */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('后发起的价格刷新先完成时，先发起的旧响应不得覆盖', async () => {
  setRemotePrices({});
  setPriceFeedTestUrl('https://price.test/feed.json');
  const pending = [];
  mock.method(globalThis, 'fetch', () => new Promise((resolve) => pending.push(resolve)));

  const first = refreshPriceFeed();
  const second = refreshPriceFeed();
  assert.equal(pending.length, 2);

  // 新请求先返回（a=2）
  pending[1](new Response(JSON.stringify({ prices: { a: { in: 2, out: 3 } } }), { status: 200 }));
  await second;
  // 旧请求后返回（b=9）：应被代际守卫丢弃
  pending[0](new Response(JSON.stringify({ prices: { b: { in: 9, out: 9 } } }), { status: 200 }));
  await first;

  const a = resolveOfficialPrice('a');
  assert.ok(a && a.in === 2, '新表 a 必须生效');
  assert.equal(resolveOfficialPrice('b'), null, '旧响应的 b 不得覆盖新表');
  assert.equal(priceFeedStatus().count, 1);
});
