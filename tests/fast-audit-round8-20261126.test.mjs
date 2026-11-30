// 2026-11-26 第八轮「多快好省」快审：2 个轻量审查者 + 高信号模式探针。
// 确认 1 类缺陷（请求体形状未守卫，3 个出口），全部真实 HTTP / 真实执行复现。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const imp = (rel) => pathToFileURL(path.join(APP, rel)).href;
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-r8-data-'));
process.env.QQ_AGENT_DATA_DIR = DATA;
after(() => fs.rmSync(DATA, { recursive: true, force: true }));

// ─────────────────────────────────────────────────────────────────────────────
// ① bodyOf 形状守卫（真实执行）
// ─────────────────────────────────────────────────────────────────────────────
test('① bodyOf：null 归一为空对象，非对象 JSON 抛可暴露 400，显式 allowNull 保留 null', async () => {
  const { makeBodyOf } = await import(imp('src/routes/_shared.js'));
  const readBody = async () => null;
  const bodyOf = makeBodyOf(readBody);

  assert.deepEqual(await bodyOf({}), {}, 'null 默认归一成空对象');
  assert.equal(await bodyOf({}, { allowNull: true }), null, 'wallpaper 关壁纸语义保留 null');

  const primitive = makeBodyOf(async () => 'x');
  await assert.rejects(primitive({}), (e) => {
    assert.equal(e.expose, true);
    assert.equal(e.status, 400);
    assert.match(e.message, /请求体必须是 JSON 对象/);
    return true;
  });
  const arr = makeBodyOf(async () => []);
  await assert.rejects(arr({}), /请求体必须是 JSON 对象/);
  const ok = makeBodyOf(async () => ({ a: 1 }));
  assert.deepEqual(await ok({}), { a: 1 });
});

// ─────────────────────────────────────────────────────────────────────────────
// ② 真实 HTTP：三种畸形 body 不再触发 500 / TypeError 回显 / 配置污染
// ─────────────────────────────────────────────────────────────────────────────
test('② 真实 HTTP：畸形请求体在 3 个出口统一 400，config 不再被野键污染', async () => {
  const { createApp } = await import(imp('src/app.js'));
  const { getConsoleToken } = await import(imp('src/config.js'));
  const app = createApp({ log: () => {} });
  try {
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', resolve);
    });
    const port = app.server.address().port;
    const headers = { 'content-type': 'application/json', 'x-console-token': getConsoleToken() };
    const post = async (p, body) => {
      const res = await fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', headers, body });
      return { status: res.status, text: await res.text() };
    };

    // 原先 body=null 在这里抛 TypeError → 500
    const applyNull = await post('/api/protocol/apply', 'null');
    assert.equal(applyNull.status, 400);
    assert.match(applyNull.text, /没有要保存的改动/);

    // 原先 body=null 把 TypeError 原文回 400；原始类型还会被 502 兜底改写
    const testPrimitive = await post('/api/providers/test-one', '42');
    assert.equal(testPrimitive.status, 400);
    assert.match(testPrimitive.text, /请求体必须是 JSON 对象/);
    assert.ok(!testPrimitive.text.includes('Cannot read properties of null'));

    // 原先这里直接用 readBody，字符串会被 updateConfig 展开成 config["0"]
    for (const body of ['42', '"x"', '[]']) {
      const r = await post('/api/config', body);
      assert.equal(r.status, 400, `${body} 应被拒绝`);
      assert.match(r.text, /请求体必须是 JSON 对象/);
    }
    const cfg = await (await fetch(`http://127.0.0.1:${port}/api/config`, { headers })).json();
    assert.equal(Object.hasOwn(cfg, '0'), false, 'config 不能被写入野键');
  } finally {
    if (app.server.listening) await new Promise((r) => app.server.close(r));
  }
});

test('②-b 壁纸关闭语义仍显式放行 null（源码契约）', () => {
  assert.match(read('src/routes/wallpaper.js'), /bodyOf\(req, \{ allowNull: true \}\)/);
  assert.match(read('src/routes/skills.js'), /const patch = await bodyOf\(req\)/);
});
