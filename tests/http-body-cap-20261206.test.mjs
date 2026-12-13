// 2026-12-06：市场/搜索/价格源 HTTP 响应体必须有硬上限，不能只信 content-length。
import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-http-cap-'));
process.env.QQ_AGENT_DATA_DIR = tmp;

const market = await import('../src/market.js');
const { parseZip } = await import('../src/zip-install.js');

after(() => {
  mock.restoreAll();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
});

function streamResponse(chunks, { status = 200, headers = {} } = {}) {
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    }
  });
  return new Response(body, { status, headers });
}

function repeatChunk(size, count) {
  return Array.from({ length: count }, () => new Uint8Array(size));
}

test('readTextCapped/readBytesCapped：超过上限立即中止', async () => {
  await assert.rejects(
    () => market.readTextCapped(streamResponse(repeatChunk(2048, 2)), { maxBytes: 1024, what: '测试响应' }),
    /测试响应超过体积上限/
  );
  await assert.rejects(
    () => market.readBytesCapped(streamResponse(repeatChunk(2048, 2)), { maxBytes: 1024, what: '测试下载' }),
    /测试下载超过体积上限/
  );
  const text = await market.readTextCapped(streamResponse([Buffer.from('{"ok":true}')]), { maxBytes: 1024 });
  assert.equal(text, '{"ok":true}');
});

test('marketFetch：响应体超限抛错（而非静默截断/全量读入）', async () => {
  mock.method(globalThis, 'fetch', async () => streamResponse(repeatChunk(64 * 1024, 40)));
  await assert.rejects(() => market.marketFetch('/skills'), /超过体积上限|超过.*上限/);
});

test('downloadModuleZip：无 content-length 的 chunked 大包也立即中止', async () => {
  mock.method(globalThis, 'fetch', async () => streamResponse(repeatChunk(512 * 1024, 20)));
  await assert.rejects(
    () => market.downloadModuleZip({ code: 'ABCD' }),
    /安装包超过|超过体积上限/
  );
});

test('zipDirectory：UTF-8 文件名标志 + 过滤 .forge-origin.json', async () => {
  const dir = path.join(tmp, 'publish-src');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({ id: 'pub', entry: 'index.js' }));
  fs.writeFileSync(path.join(dir, 'index.js'), 'export const hooks = {};');
  fs.writeFileSync(path.join(dir, '中文文件.js'), 'export const x = 1;');
  fs.writeFileSync(path.join(dir, '.FORGE-ORIGIN.JSON'), JSON.stringify({ generatedBy: 'extension-forge' }));

  const zip = await market.__testZipDirectory(dir);
  const entries = parseZip(zip);
  const names = entries.map((e) => e.name);
  assert.ok(names.includes('中文文件.js'), `中文名必须按 UTF-8 正确解码，实际 ${JSON.stringify(names)}`);
  assert.equal(names.some((n) => n.toLowerCase() === '.forge-origin.json'), false, '发布包不得包含安装来源标记');
  assert.ok(names.includes('plugin.json') && names.includes('index.js'));
});
