// 2026-11-27 BUGHUNT-Y1~Y3 + 历史待确认复核 回归测试。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { resolveSpecializedRoute } from '../src/llm.js';
import { resolveModelPrice } from '../src/model-prices.js';

const read = (p) => fs.readFileSync(p, 'utf8');

// ── 复核项 ─────────────────────────────────────────────────────────────
test('复核-1：HTTP 令牌空串统一沿用 WS 令牌（与构造函数/UI 文案一致）', async () => {
  const { OneBotClient } = await import('../src/onebot.js');
  const c = new OneBotClient({ wsUrl: 'ws://127.0.0.1:1', httpUrl: 'http://127.0.0.1:1', accessToken: 'WS_TOKEN', httpToken: 'OLD' });
  c.reconnect = async () => {};
  assert.equal(c.httpToken, 'OLD');
  await c.setEndpoint({ accessToken: 'WS_TOKEN', httpToken: '' });
  assert.equal(c.httpToken, 'WS_TOKEN', '空串不能把 HTTP 令牌清掉；应回落到 WS 令牌');
  await c.setEndpoint({ accessToken: 'WS_TOKEN', httpToken: 'HTTP_TOKEN' });
  assert.equal(c.httpToken, 'HTTP_TOKEN', '显式不同令牌仍单独生效');
});

test('复核-3：walkCollect 有 realpath visited 集防符号链接环', () => {
  const s = read('src/self-update.js');
  const seg = s.slice(s.indexOf('export function walkCollect'), s.indexOf('export function walkCollect') + 500);
  assert.ok(seg.includes('visited.has(real)'), '须有环检测');
  assert.ok(seg.includes('fs.realpathSync(dir)'), '须 realpath');
});

test('复核-4：屏幕匹配不再纯按索引', () => {
  const s = read('electron/desktop-pet.js');
  const seg = s.slice(s.indexOf('BUGHUNT-Y'), Math.max(0, s.indexOf('BUGHUNT-Y') + 100));
  const pet = read('electron/desktop-pet.js');
  assert.ok(pet.includes('normId(item.display_id)'), '须按 display_id 形态匹配');
  assert.ok(!pet.includes('if (idx >= 0 && sources[idx]) source = sources[idx]'), '不得再纯索引');
});

// ── Y1 插件生命周期 ────────────────────────────────────────────────────
test('Y1-1：activate 清熔断状态', () => {
  const m = read('src/skills/manager.js');
  const at = m.indexOf('  activate(id, context = {}) {');
  const seg = m.slice(at, at + 400);
  assert.ok(seg.includes('resetBreakerFor(id)'), '须清熔断');
});

test('Y1-2：救援链不再重复 activate', () => {
  const p = read('src/plugin-loader.js');
  assert.ok(!p.includes("prevSkill.activate({ reason: 'reload-failed' })"), '不得重复激活');
});

test('Y1-3：async activate 的 reject 被接住', () => {
  const m = read('src/skills/manager.js');
  const seg = m.slice(m.indexOf('#safeCall(skill, method, arg)'), m.indexOf('#safeCall(skill, method, arg)') + 500);
  assert.ok(seg.includes('typeof r.then'), '须识别 Promise');
  assert.ok(seg.includes('.catch('), '须 catch');
});

test('Y1-4：maxPartsChars 超限真正截断', () => {
  const g = read('src/tool-guard.js');
  const seg = g.slice(g.indexOf('BUGHUNT-Y1 BUG-4'), g.indexOf('BUGHUNT-Y1 BUG-4') + 900);
  assert.ok(seg.includes('next.content.splice'), '须真删内容');
  assert.ok(!seg.includes('next.content.push({ type: \'text\', text: `（护栏：返回总量约'), '不得只追加说明');
});

// ── Y2 价格与路由 ──────────────────────────────────────────────────────
test('Y2-1：跨 provider 不泄露主 Key', () => {
  const l = read('src/llm.js');
  const seg = l.slice(l.indexOf('BUGHUNT-Y2 BUG-1'), l.indexOf('BUGHUNT-Y2 BUG-1') + 400);
  assert.ok(seg.includes('apiKey: ep.apiKey'), '须只用目标端点 Key');
  assert.ok(!seg.includes('apiKey: ep.apiKey || api.apiKey'), '不得 fallback');
});

test('Y2-2：空价格表判失败不清缓存', () => {
  const f = read('src/price-feed.js');
  const seg = f.slice(f.indexOf('BUGHUNT-Y2 BUG-2'), f.indexOf('BUGHUNT-Y2 BUG-2') + 300);
  assert.ok(seg.includes('if (!Object.keys(prices).length) return null'), '空表须判失败');
});

test('Y2-3：远程价格与内置条目浅合并保留 peak/image', () => {
  const p = read('src/model-prices.js');
  const seg = p.slice(p.indexOf('BUGHUNT-Y2 BUG-3'), p.indexOf('BUGHUNT-Y2 BUG-3') + 500);
  assert.ok(seg.includes('{ ...builtIn, ...remote }'), '须浅合并');
});

test('Y2-4：价格表不读原型链', () => {
  const p = read('src/model-prices.js');
  assert.ok(p.includes('Object.prototype.hasOwnProperty.call(table, raw)'), '须自有属性');
});

test('Y2-5：自定义价大小写兜底', () => {
  const cfg = { api: { modelPrices: { 'GPT-4': { in: 1, out: 2 } } } };
  const r = resolveModelPrice('gpt-4', cfg);
  assert.equal(r.source, 'custom', '小写查到大写键');
  assert.equal(r.in, 1);
});

// ── Y3 社区与反馈 ──────────────────────────────────────────────────────
test('Y3-1：屏蔽名单新增用并集不缩小', () => {
  const c = read('src/community.js');
  const seg = c.slice(c.indexOf('BUGHUNT-Y3 BUG-1'), c.indexOf('BUGHUNT-Y3 BUG-1') + 450);
  assert.ok(seg.includes('[...local, ...toAdd, ...added]'), '须并集');
});

test('Y3-2：上传成功判定用 !== true', () => {
  const f = read('ui/app/10-feedback.js');
  assert.ok(!f.includes('data.ok === false'), '不得再用 false 判定');
  assert.equal((f.match(/data\.ok !== true/g) || []).length, 2, '两处都改');
});

test('Y3-3：金句上传不带本机绝对路径', () => {
  const f = read('ui/app/10-feedback.js');
  assert.ok(f.includes("String(x.file).split(/[\\\\/]/).pop()"), '须取 basename');
  assert.ok(f.includes('file: du ?'), '有 dataUrl 时不传 file');
});
