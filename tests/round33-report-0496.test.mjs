// 2026-11-23 外部审查报告 0.4.9.6（BUG-01 ~ BUG-10）回归测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { providers as doctorProviders } from '../src/harness/doctor/index.js';
import { parseDay, parseWhen } from '../skills/schedule/index.js';
import { resolveWindowBounds } from '../electron/window-state.js';
import { readHandover, writeHandover, RELAUNCH_HANDOVER_MS } from '../electron/boot-state.js';
import { GistStore } from '../plugins/mem-layered/lib/gist.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const NOW = 1_700_000_000_000;
// 2026-11-23 是周一
const MONDAY = new Date(2026, 10, 23, 13, 0, 0).getTime();

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-r33-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ── BUG-01：模型逐个审的解析键必须与回包键一致 ───────────────────────────
test('BUG-01 triage-parse：按 batch.key 读取，单批/同文件多批都能出结果', () => {
  const parse = doctorProviders['doctor.triage-parse'];
  assert.equal(typeof parse, 'function');
  const batches = [
    { file: 'src/a.js', key: 'src/a.js#0', hits: [{ line: 10, ruleId: 'r1' }, { line: 20, ruleId: 'r2' }] },
    { file: 'src/a.js', key: 'src/a.js#1', hits: [{ line: 30, ruleId: 'r3' }] }
  ];
  const replies = {
    'src/a.js#0': '[{"index":1,"verdict":"true-problem","reason":"真问题"},{"index":2,"verdict":"false-positive","reason":"误报"}]',
    'src/a.js#1': '[{"index":1,"verdict":"by-design","reason":"设计如此"}]'
  };
  const out = parse({ batches, replies });
  assert.equal(out.entries.length, 3, '三批命中都应有结论');
  const byKey = new Map(out.entries.map((e) => [e.key, e]));
  assert.equal(byKey.get('src/a.js:10:r1')?.verdict, 'true-problem');
  assert.equal(byKey.get('src/a.js:20:r2')?.verdict, 'false-positive');
  assert.equal(byKey.get('src/a.js:30:r3')?.verdict, 'by-design');
  // 对外的 files 仍按文件聚合，且不能被后一批覆盖
  assert.equal(out.files['src/a.js'].length, 3);
});

// ── BUG-02：下周日必须晚于下周一 ─────────────────────────────────────────
test('BUG-02 schedule：下周日=12-06，不会落回本周日', () => {
  const d = parseDay('下周日', MONDAY).date;
  assert.equal(d.getMonth() + 1, 12);
  assert.equal(d.getDate(), 6);
  const p = parseWhen('下周日 09:00', { now: MONDAY });
  const at = new Date(p.at);
  assert.equal(at.getDate(), 6);
  assert.equal(at.getHours(), 9);
});

// ── BUG-03：明晚/明早 的日期与时段 ───────────────────────────────────────
// 2026-11-24 修订：原测试把"明晚12点"断言在 24 日（明天零点），与"今晚12点"撞车。
//   中文语义里"明晚12点"= 明天入夜跨过去 = 后天(25日)零点，故断言改为 25。
//   其余明晚8点 / 明早7点 仍落在明天，不变。
test('BUG-03 schedule：明晚8点 / 明早7点落在明天；明晚12点落在后天零点', () => {
  const evening = new Date(parseWhen('明晚8点', { now: MONDAY }).at);
  assert.equal(evening.getDate(), 24);
  assert.equal(evening.getHours(), 20);

  const morning = new Date(parseWhen('明早7点', { now: MONDAY }).at);
  assert.equal(morning.getDate(), 24);
  assert.equal(morning.getHours(), 7);

  const midnight = new Date(parseWhen('明晚12点', { now: MONDAY }).at);
  assert.equal(midnight.getDate(), 25);
  assert.equal(midnight.getHours(), 0);

  // 对照：今晚12点仍是次日 0 点
  const tonight = new Date(parseWhen('今晚12点', { now: MONDAY }).at);
  assert.equal(tonight.getDate(), 24);
  assert.equal(tonight.getHours(), 0);

  // 只有“明晚/明早”没有具体时刻时也应能识别（默认 19:00 / 09:00）
  const eveningOnly = new Date(parseWhen('明晚', { now: MONDAY }).at);
  assert.equal(eveningOnly.getDate(), 24);
  assert.equal(eveningOnly.getHours(), 19);
  const morningOnly = new Date(parseWhen('明早', { now: MONDAY }).at);
  assert.equal(morningOnly.getDate(), 24);
  assert.equal(morningOnly.getHours(), 9);
});

// ── BUG-04：窗口位置也要夹进所在屏幕 ─────────────────────────────────────
test('BUG-04 window-state：x/y 越界时整体平移回屏幕，右/下边缘不越界', () => {
  const single = [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }];
  const r1 = resolveWindowBounds({ x: 1800, y: 0, width: 2560, height: 1400 }, single);
  assert.ok(r1);
  assert.equal(r1.width, 1920);
  assert.equal(r1.x, 0);
  assert.ok(r1.x + r1.width <= 1920);
  assert.ok(r1.y + r1.height <= 1040);

  const dual = [
    { workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
    { workArea: { x: 1920, y: 0, width: 1280, height: 1024 } }
  ];
  const r2 = resolveWindowBounds({ x: 2000, y: 0, width: 1900, height: 900 }, dual);
  assert.ok(r2);
  assert.equal(r2.width, 1280, '副屏只有 1280 宽，窗口应夹到副屏宽');
  assert.equal(r2.x, 1920);
  assert.equal(r2.x + r2.width, 3200, '右边缘应贴住副屏右边界');
  assert.ok(r2.y + r2.height <= 1024);

  // 窗口在副屏且副屏够大：不应被主屏尺寸限制
  const dualBig = [
    { workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
    { workArea: { x: 1920, y: 0, width: 2560, height: 1400 } }
  ];
  const r3 = resolveWindowBounds({ x: 2000, y: 0, width: 2400, height: 1300 }, dualBig);
  assert.equal(r3.width, 2400);
  assert.equal(r3.height, 1300);
  assert.ok(r3.x + r3.width <= 1920 + 2560);
});

// ── BUG-05：下载超限不能留下 0 字节文件 ──────────────────────────────────
test('BUG-05 safe-fetch：超限抛错后目标文件不存在（不再残留 0 字节）', async (t) => {
  const { safeFetchBinaryToFile } = await import('../src/safe-fetch.js');
  const { getConfig, setRuntimeConfig } = await import('../src/config.js');
  const prev = getConfig();
  setRuntimeConfig({ ...prev, security: { ...(prev.security || {}), allowLoopback: true } });
  t.after(() => { try { setRuntimeConfig(prev); } catch { /* ignore */ } });

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(Buffer.alloc(4000, 1));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const dir = tmpDir(t);
  const dest = path.join(dir, 'out.bin');
  try {
    await assert.rejects(
      () => safeFetchBinaryToFile(`http://127.0.0.1:${port}/big`, dest, 1024, { timeoutMs: 5000 }),
      /大小上限/
    );
    assert.equal(fs.existsSync(dest), false, '超限后不应残留文件');
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

// ── BUG-06：开发工单下拉签名包含 running ─────────────────────────────────
test('BUG-06 dev-chat：会话签名带上 running，切换“开发中”会重绘', () => {
  assert.match(read('ui/desktop-pet/dev-chat.js'), /String\(state\.running \|\| ''\)/);
});

// ── BUG-07：禁言通知两个 id 都缺失时必须忽略 ─────────────────────────────
test('BUG-07 app.js：user_id 与 self_id 同时为空时不再 fail-open', () => {
  assert.match(read('src/app.js'), /if \(!userId \|\| userId !== evSelfId\)/);
});

// ── BUG-08：重试链在途时仍响应“显示主界面” ───────────────────────────────
test('BUG-08 main.js：去重分支里窗口已存在就 show + focus', () => {
  const src = read('electron/main.js');
  assert.match(src, /if \(!isRetry && coreReadyRetryTimer\) \{/);
  assert.match(src, /mainWindow\.show\(\)/);
});

// ── BUG-09：交接标记做镜像名校验，且把 marker 传给判活函数 ───────────────
test('BUG-09 boot-state：isPidAlive 能拿到 marker（含 image）', (t) => {
  const dir = tmpDir(t);
  writeHandover(dir, '重启接收方启动中', NOW, 4242, { owner: 'child', image: 'qq agent.exe' });
  let seen = null;
  const got = readHandover(dir, {
    now: NOW,
    maxAgeMs: RELAUNCH_HANDOVER_MS,
    isPidAlive: (pid, marker) => { seen = { pid, marker }; return true; }
  });
  assert.ok(got);
  assert.equal(seen.pid, 4242);
  assert.equal(seen.marker.image, 'qq agent.exe');

  assert.match(read('electron/main.js'), /function handoverChildAlive/);
  assert.match(read('electron/main.js'), /processImageName\(pid\)/);
});

// ── BUG-10：gist 命中权重显式 +2 ─────────────────────────────────────────
test('BUG-10 gist：要旨词命中按 +2 计权，不再依赖重复拼接', (t) => {
  const dir = tmpDir(t);
  const store = new GistStore(dir, () => ({ gistEnabled: true }));
  store.doc.chats['group:1'] = [{ id: 'g1', when: NOW, gist: 'apple banana', keywords: [] }];
  const hits = store.search('apple', { chatKey: 'group:1' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].matchHits, 2, 'gist 命中应与关键词同权 +2');
});
