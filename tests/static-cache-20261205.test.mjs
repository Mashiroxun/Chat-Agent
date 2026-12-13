// 2026-12-05 回归：UI 静态资源带 ETag；If-None-Match 命中返回 304。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-static-'));
process.env.QQ_AGENT_DATA_DIR = TMP;
const { createApp } = await import('../src/app.js');

after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

test('静态 UI：返回 ETag，带 If-None-Match 时 304 且不再发 body', async () => {
  const app = createApp({ log: () => {} });
  try {
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = app.server.address();
    const url = `http://127.0.0.1:${port}/app/00-core.js`;

    const first = await fetch(url);
    assert.equal(first.status, 200);
    const body = await first.text();
    assert.ok(body.length > 1000, '应返回真实 UI 脚本');
    const etag = first.headers.get('etag');
    assert.ok(etag, '静态资源必须带 ETag');
    assert.equal(first.headers.get('cache-control'), 'no-cache');
    assert.equal(Number(first.headers.get('content-length')), Buffer.byteLength(body));

    const second = await fetch(url, { headers: { 'if-none-match': etag } });
    assert.equal(second.status, 304, 'If-None-Match 命中应返回 304');
    assert.equal(await second.text(), '', '304 不应再发 body');
  } finally {
    if (app.server.listening) await new Promise((r) => app.server.close(r));
  }
});
