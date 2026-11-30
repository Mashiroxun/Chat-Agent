// 2026-11-27：random-image 过滤函数（此前 0% 覆盖）。
//
// 重点锁 R-18G：Pixiv / PXVE 的 x_restrict=2 表示 R-18G，旧实现只认 ===1，
// 在响应缺 sanity_level/categories 时会把 R-18G 当成安全图放行。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isR18Illust, isR15Illust, isR0Only,
  isMultiPersonIllust, isMultiCharacterIllust, isMaleCharacterIllust, isHorrorIllust,
  isPairingKeyword, buildSearchWord, hasQualityTag, illustScore
} from '../skills/random-image/filters.js';

const tag = (name) => ({ name });

test('R-18G（x_restrict=2 / restrict=2）必须按 R-18 拦截，不能当 R-0 放行', () => {
  for (const il of [{ x_restrict: 2 }, { restrict: 2 }, { x_restrict: '2' }]) {
    assert.equal(isR18Illust(il), true, `isR18Illust 漏掉 ${JSON.stringify(il)}`);
    assert.equal(isR0Only(il), false, `isR0Only 放过了 ${JSON.stringify(il)}`);
  }
});

test('R-18 / R-15 / R-0 的常规判据', () => {
  assert.equal(isR18Illust({ x_restrict: 1 }), true);
  assert.equal(isR18Illust({ sanity_level: 6 }), true);
  assert.equal(isR18Illust({ categories: ['R-18G'] }), true);
  assert.equal(isR18Illust({ categories: ['R-0'] }), false);

  assert.equal(isR15Illust({ sanity_level: 2 }), true);
  assert.equal(isR15Illust({ categories: ['R-15'] }), true);
  assert.equal(isR15Illust({ categories: ['R-0'] }), false);

  assert.equal(isR0Only({ categories: ['R-0'] }), true);
  assert.equal(isR0Only({}), true, '没有分级字段时按 R-0 处理（与旧行为一致）');
  assert.equal(isR0Only({ sanity_level: 2 }), false);
  assert.equal(isR0Only({ categories: ['R-18'] }), false);
});

test('多人 / 多角色 / 男性角色 / 恐怖标签', () => {
  assert.equal(isMultiPersonIllust({ tags: [tag('2girls')] }), true);
  assert.equal(isMultiPersonIllust({ tags: [tag('solo')] }), false);

  assert.equal(isMultiCharacterIllust({ tags: [tag('刻晴'), tag('甘雨')] }), true);
  assert.equal(isMultiCharacterIllust({ tags: [tag('刻晴'), tag('highres')] }), false);

  assert.equal(isMaleCharacterIllust({ tags: [tag('少年')] }), true);
  assert.equal(isMaleCharacterIllust({ tags: [tag('女の子')] }), false);

  assert.equal(isHorrorIllust({ tags: [tag('gore')] }), true);
  assert.equal(isHorrorIllust({ tags: [tag('highres')] }), false);
});

test('配对关键词与搜索词拼接', () => {
  assert.equal(isPairingKeyword('刻晴×甘雨'), true);
  assert.equal(isPairingKeyword('A and B'), true);
  assert.equal(isPairingKeyword('couple'), true);
  assert.equal(isPairingKeyword('刻晴'), false);

  assert.equal(buildSearchWord('刻晴', true, false), '刻晴 solo');
  assert.equal(buildSearchWord('刻晴', false, true), '刻晴', 'femaleOnly 不参与拼词');
});

test('质量标签 OR 过滤与打分', () => {
  assert.equal(hasQualityTag({ tags: [] }, ''), true, '未配置质量标签时全放行');
  assert.equal(hasQualityTag({ tags: [tag('highres')] }, 'highres, best'), true);
  assert.equal(hasQualityTag({ tags: [tag('lowres')] }, 'highres, best'), false);

  const small = illustScore({ width: 600, height: 800, tags: [tag('a')] });
  const big = illustScore({ width: 2000, height: 3000, tags: [tag('a')] });
  assert.ok(big > small, '分辨率高的图分数应更高');
  const quality = illustScore({ width: 600, height: 800, tags: [tag('highres')] });
  assert.ok(quality > small, '质量标签应加分');
});
