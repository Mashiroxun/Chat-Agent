// 2026-11-27：同一 URL 的并发视频 probe 只能下载一次，且不能残留 .part。
//
// 旧实现每个 probe 各自下载、各自 rename 到同一个 v_<hash>.mp4；.part 名只有
// pid+毫秒，同一毫秒内会撞名互相截断；先完成的一路 rename 后，后一路在 Windows
// 上还可能 rename 失败，导致明明下载成功却返回 null（视频退化成只读元信息）。
//
// 这里用本地 HTTP 服务把“两路同时进入下载分支”放大：服务端延迟 80ms 再回包，
// 修复前两路都会发请求（hits=2），修复后只发一次（hits=1）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

test('同 URL 并发 probe 只下载一次，不残留 .part，两路都拿到文件', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-vr-'));
  const prevDataDir = process.env.QQ_AGENT_DATA_DIR;
  process.env.QQ_AGENT_DATA_DIR = dataDir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.QQ_AGENT_DATA_DIR;
    else process.env.QQ_AGENT_DATA_DIR = prevDataDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // 必须在设置 DATA_DIR 之后再 import：config.js 在模块加载时固化 DATA_DIR。
  const { VideoReader } = await import('../src/video-reader.js');
  const { getConfig, setRuntimeConfig } = await import('../src/config.js');
  const prevCfg = getConfig();
  setRuntimeConfig({ ...prevCfg, security: { ...(prevCfg.security || {}), allowLoopback: true } });
  t.after(() => { try { setRuntimeConfig(prevCfg); } catch { /* ignore */ } });

  const body = Buffer.alloc(64 * 1024, 7);
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits++;
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(body.length) });
      res.end(body);
    }, 80);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  });

  const reader = new VideoReader({ call: async () => { throw new Error('本用例不需要 onebot'); } });
  const url = `http://127.0.0.1:${server.address().port}/v.mp4`;
  const [a, b] = await Promise.all([
    reader.probe({ url }, { count: 1 }),
    reader.probe({ url }, { count: 1 })
  ]);

  assert.equal(hits, 1, '同一 URL 的并发 probe 应共用一次下载');
  for (const r of [a, b]) {
    assert.equal(r.sizeBytes, body.length, '两路都应拿到完整的本地文件');
  }

  const dir = path.join(dataDir, 'video-cache');
  const files = fs.readdirSync(dir);
  assert.equal(files.filter((f) => f.endsWith('.part')).length, 0, '不应残留 .part');
  assert.equal(files.filter((f) => /^v_[0-9a-f]{16}\.mp4$/.test(f)).length, 1, '只应有一个缓存副本');
});
