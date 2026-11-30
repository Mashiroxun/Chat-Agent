// 回归测试：恢复窗口几何必须夹到屏幕可用区（2026-11-18 修，P2）
//
// 原实现只有下限没有上限，且"窗口比屏幕还大"被当成合法。用户从 4K/超宽屏换到
// 1080p 之后，窗口右边缘与底边缘落到屏幕外 —— 主窗口 frame:false，自绘的 ✕ 在
// 右上角，既关不掉也拖不回来。
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { resolveWindowBounds, WINDOW_MIN_W, WINDOW_MIN_H } = await import('../electron/window-state.js');

const small = [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }];

test('4K 上的大窗口换到 1080p：宽高被夹到屏幕可用区', () => {
  const r = resolveWindowBounds({ x: 0, y: 0, width: 2560, height: 1400 }, small);
  assert.ok(r, '仍应恢复（有交集）');
  assert.equal(r.width, 1920);
  assert.equal(r.height, 1040);
  assert.ok(r.x + r.width <= 1920, '右边缘必须在屏内，否则 ✕ 够不着');
  assert.ok(r.y + r.height <= 1040, '底边缘必须在屏内');
});

test('窗口小于屏幕：原样保留', () => {
  const r = resolveWindowBounds({ x: 100, y: 80, width: 1280, height: 800 }, small);
  assert.deepEqual(r, { x: 100, y: 80, width: 1280, height: 800, maximized: false });
});

test('小于窗口最小尺寸：抬到下限', () => {
  const r = resolveWindowBounds({ x: 0, y: 0, width: 320, height: 200 }, small);
  assert.equal(r.width, WINDOW_MIN_W);
  assert.equal(r.height, WINDOW_MIN_H);
});

test('完全在屏幕外：返回 null（沿用原语义，让调用方回默认位置）', () => {
  const r = resolveWindowBounds({ x: 9000, y: 9000, width: 1280, height: 800 }, small);
  assert.equal(r, null);
});

test('多屏：上限取最大那块屏，不会因为副屏小而误伤', () => {
  const displays = [
    { workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
    { workArea: { x: 1920, y: 0, width: 2560, height: 1400 } }
  ];
  const r = resolveWindowBounds({ x: 2000, y: 0, width: 2400, height: 1300 }, displays);
  assert.equal(r.width, 2400, '没超过最大屏宽度，不应被夹');
  assert.equal(r.height, 1300);
});

test('缺失/非数值字段：用下限兜底而不是产生 NaN', () => {
  const r = resolveWindowBounds({ x: NaN, y: undefined, width: NaN, height: 'abc' }, small);
  assert.ok(r);
  assert.equal(r.width, WINDOW_MIN_W);
  assert.equal(r.height, WINDOW_MIN_H);
  assert.equal(r.x, 0);
  assert.equal(r.y, 0);
});
