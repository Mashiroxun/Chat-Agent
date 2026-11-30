// 回归 BUG-3（2026-11-17）：滑条位置 ↔ 档位换算必须往返对称。
// 修复前：tierToSlider(3, 0)=20，但 sliderToTier(20) 因 tier2 上界是闭区间
// 判成 2 档 → 3 档概率 0% 的已存配置每次回填滑条都被静默改成 2 档。
// R13 P1：ui/vendor 镜像曾漏同步该修复，测试只喂 src 侧放跑了漂移。
// 现在所有用例同喂两份实现，任一侧回退都会立刻抓到。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sliderToTier, tierToSlider, TIER_SLIDER_BANDS } from '../src/tier-slider.js';
import {
  sliderToTier as uiSliderToTier,
  tierToSlider as uiTierToSlider,
  TIER_SLIDER_BANDS as UI_BANDS
} from '../ui/vendor/tier-slider.js';

const IMPLS = [
  ['后端 src', { sliderToTier, tierToSlider, bands: TIER_SLIDER_BANDS }],
  ['前端 UI 镜像', { sliderToTier: uiSliderToTier, tierToSlider: uiTierToSlider, bands: UI_BANDS }]
];

test('tierToSlider → sliderToTier 往返对称（含所有边界与 3 档概率两端）', () => {
  const cases = [
    [1, 0], [2, 0],
    [3, 0], [3, 25], [3, 50], [3, 99.9], [3, 100],
    [4, 0]
  ];
  for (const [name, impl] of IMPLS) {
    for (const [tier, pct] of cases) {
      const pos = impl.tierToSlider(tier, pct);
      const back = impl.sliderToTier(pos);
      assert.equal(back.tier, tier, `${name}: tier ${tier} / ${pct}% → pos ${pos} → tier ${back.tier}（往返不对称）`);
    }
  }
});

test('3 档概率 0% 与 100% 的边界精确对应 20 / 90', () => {
  for (const [name, impl] of IMPLS) {
    assert.equal(impl.tierToSlider(3, 0), impl.bands.tier2End, `${name}: 3 档 0% 应落在分界点 20`);
    assert.equal(impl.tierToSlider(3, 100), impl.bands.tier3End, `${name}: 3 档 100% 应落在分界点 90`);
    assert.deepEqual(impl.sliderToTier(20), { tier: 3, randomPercent: 0 });
    assert.deepEqual(impl.sliderToTier(90), { tier: 3, randomPercent: 100 });
  }
});

test('分界点归属连续无歧义：10→1 档，20→3 档，90→3 档，91→4 档', () => {
  for (const [name, impl] of IMPLS) {
    assert.equal(impl.sliderToTier(10).tier, 1, name);
    assert.equal(impl.sliderToTier(19).tier, 2, name);
    assert.equal(impl.sliderToTier(20).tier, 3, name);
    assert.equal(impl.sliderToTier(90).tier, 3, name);
    assert.equal(impl.sliderToTier(91).tier, 4, name);
  }
});
