// 2026-11-29 静默失败专项遗留 P3 回归测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(p, 'utf8');

test('3-4 僵尸会话写回检查 atomicWriteText 返回值', () => {
  const s = read('src/sessions.js');
  assert.ok(s.includes('if (!atomicWriteSessionFile('), '须检查返回值');
  assert.ok(s.includes('僵尸会话 ${data.id}'), '写失败须留日志');
});

test('4-3 重试恢复的 trigger id 优先保留', () => {
  const s = read('src/orchestrator.js');
  assert.ok(s.includes('this.pendingRetryIds'), '须有 retry id 暂存');
  assert.ok(s.includes('已优先保留 ${kept.length} 条重试触发消息'), 'slice 前须保留');
});

test('4-5 densify 返回 idMap 并同步会话快照', () => {
  const st = read('src/store.js');
  assert.ok(st.includes('const idMap = new Map()'), 'densify 须返回映射');
  const r = read('src/routes/sessions.js');
  assert.ok(r.includes('r.idMap instanceof Map'), '路由须同步 trigger');
});

test('4-2 atMe 提示带上被 @ 那条正文', () => {
  const s = read('src/prompt.js');
  const at = s.indexOf('export function buildTriggerBlock');
  const seg = s.slice(at, at + 1600);
  assert.ok(seg.includes('那条说的是'), '须附上 @ 那条内容');
});

test('5-4 群发 sending 用 finally 复位', () => {
  const s = read('ui/app/10-feedback.js');
  const at = s.indexOf('#bc-send');
  const seg = s.slice(at, at + 9000);
  assert.ok(seg.includes('} finally {\n      sending = false;'), '须 finally 复位');
});

test('T5 裁判触发批文本从最新往前取', () => {
  const s = read('src/orchestrator.js');
  const at = s.indexOf('#triggerText(triggerEntries) {');
  const seg = s.slice(at, at + 900);
  assert.ok(seg.includes('for (let i = lines.length - 1'), '须从尾部取');
});

test('bundle 读失败不再返空 Buffer', () => {
  const s = read('src/bundle.js');
  assert.ok(s.includes('throw new Error(`读取失败：${rel}'), '须抛出');
  assert.ok(s.includes('跳过读取失败的数据文件'), '调用方须跳过');
});

test('protocol-detect 不再只探前 6 个端口', () => {
  const s = read('src/protocol-detect.js');
  assert.ok(!s.includes('wsPort).filter(Boolean)).slice(0, 6)'), '不得截断');
});

test('media-data 超限如实标记', () => {
  const s = read('src/routes/sessions.js');
  assert.ok(s.includes('requested: rawItems.length'), '须回传被截断信息');
});

test('5-3 复查：saveConfig 已有 timeoutMs（误报，不改）', () => {
  const s = read('ui/app/08-modals.js');
  assert.ok(s.includes("timeoutMs: 20000"), '实际 POST 已有超时');
});
