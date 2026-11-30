// 2026-11-27 BUGHUNT-V1/V2/V3 真实 bug 回归测试。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { expandForwardNodes, extractMediaFromSegments } from '../src/onebot.js';

// ── V1 BUG-1/2/4：转发媒体 ─────────────────────────────────────────────
test('V1-1：字符串形态 CQ 转发能提取图片/表情，与数组形态口径一致', async () => {
  const nodes = [{ sender: { user_id: '123', nickname: '张三' },
    content: '[CQ:image,file=a.png,url=http://x/a.png]看这张[CQ:face,id=13]' }];
  const r = await expandForwardNodes(nodes);
  assert.ok(r.text.includes('[图片]'), '正文应有图片占位');
  assert.ok(r.text.includes('[表情13]'), '正文应有表情占位');
  assert.ok(r.media.some((m) => m.kind === 'image' && m.url.includes('a.png')), 'media 须含图片');
  assert.ok(r.media.some((m) => m.kind === 'face'), 'media 须含表情');
});

test('V1-2：转发媒体数量有上限（不排 600 个下载任务）', async () => {
  const many = [{ sender: { user_id: '1', nickname: 'x' },
    message: [{ type: 'text', data: { text: 'hi' } },
      ...Array.from({ length: 40 }, () => ({ type: 'image', data: { url: 'http://x/a.png' } }))] }];
  const r = await expandForwardNodes(many);
  assert.ok(r.media.length <= 30, '媒体数须封顶 30');
});

test('V1-4：转发 maxChars 判定在 push 前，不越界', async () => {
  const nodes = Array.from({ length: 40 }, (_, i) => ({
    sender: { user_id: String(i), nickname: 'n' },
    content: 'x'.repeat(200)
  }));
  const r = await expandForwardNodes(nodes, { maxChars: 1000 });
  assert.ok(r.text.length <= 1000 + 80, `不应显著越界（实际 ${r.text.length}）`);
});

// ── V1 BUG-3：缓存图片魔数校验 ─────────────────────────────────────────
test('V1-3：图片缓存写入/读取/拼装三处都有类型校验', () => {
  const ic = fs.readFileSync('src/image-cache.js', 'utf8');
  assert.match(ic, /const mime = detectMime\(buffer\);\s*\n\s*if \(!mime\) throw/, '写入须验魔数');
  assert.match(ic, /detectMime\(buffer\)[\s\S]{0,200}return null/, '读取须验魔数');
  const tools = fs.readFileSync('src/tools.js', 'utf8');
  assert.match(tools, /\^image\\\/\(\?:png\|jpeg\|gif\|webp\|bmp\)\$/, 'data URL 须白名单');
});

// ── V2 BUG-C2/C4/C1/C3：缓存失效 ───────────────────────────────────────
test('V2-C2：图片缓存索引降级后可恢复重读', () => {
  const ic = fs.readFileSync('src/image-cache.js', 'utf8');
  const seg = ic.slice(ic.indexOf('function loadIndex()'), ic.indexOf('function loadIndex()') + 900);
  assert.ok(seg.includes('!indexDegraded'), '降级后须允许重试');
  assert.ok(seg.includes('indexDegraded = false'), '读成功须清降级标记');
});

test('V2-C4：memory.invalidate 同时清 sticky 提示词缓存', () => {
  const m = fs.readFileSync('src/memory.js', 'utf8');
  assert.ok(m.includes('invalidateStickyMemory(k)'), '须调用 sticky 失效');
  const pc = fs.readFileSync('src/memory-prompt-cache.js', 'utf8');
  assert.ok(pc.includes('export function invalidateStickyMemory'), '须导出失效函数');
});

test('V2-C1：两条前缀重建路径共用可用性过滤', () => {
  const cw = fs.readFileSync('src/cache-warm.js', 'utf8');
  assert.ok(cw.includes('function filteredToolDefs()'), '须有共用过滤函数');
  assert.equal((cw.match(/filteredToolDefs\(\)/g) || []).length >= 3, true, '两处重建都须调用');
});

test('V2-C3：warmOnce 去重键含模型与端点', () => {
  const cw = fs.readFileSync('src/cache-warm.js', 'utf8');
  const seg = cw.slice(cw.indexOf('const dedupKey = '), cw.indexOf('const dedupKey = ') + 350);
  assert.ok(seg.includes('apiNow.model'), '须含模型');
  assert.ok(seg.includes('apiNow.baseUrl'), '须含端点');
});

// ── V3 BUG-1/2/5：插件运行时 ────────────────────────────────────────────
test('V3-1：requires 判定过滤 null 占位 provider', () => {
  const m = fs.readFileSync('src/skills/manager.js', 'utf8');
  const seg = m.slice(m.indexOf('const providers = this.capabilities.providersOf(cap)'),
    m.indexOf('const providers = this.capabilities.providersOf(cap)') + 250);
  assert.ok(seg.includes('p.provider !== null'), '须过滤占位');
});

test('V3-2：覆盖注册保持 provider 顺序，不切换第一提供者', () => {
  const cap = fs.readFileSync('src/skills/capabilities.js', 'utf8');
  assert.ok(cap.includes('keepOrder = false'), 'removeOwner 须支持保序模式');
  const m = fs.readFileSync('src/skills/manager.js', 'utf8');
  assert.ok(m.includes('removeOwner(id, { keepOrder: true })'), '覆盖注册须保序');
});

test('V3-5：async available / dev.* provider 的 Promise 被拒绝', () => {
  const m = fs.readFileSync('src/skills/manager.js', 'utf8');
  assert.ok(m.includes("typeof r.then === 'function'"), 'available 须拒 thenable');
  const a = fs.readFileSync('src/app.js', 'utf8');
  assert.ok(a.includes('typeof out.then === \'function\''), 'dev.* 须拒 thenable');
});
