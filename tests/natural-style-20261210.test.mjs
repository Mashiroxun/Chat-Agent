// 2026-12-10：自然度专项回归。
//   · 同一个人重复拍：只存档、不再每次唤醒（拍一拍反射弧）
//   · 表情候选：有备注/标签的优先；只有 QQ 原始 desc 的不再靠 ID 顶到最前
//   · 策略段：同一张表情一天最多 2~3 次
//   · 人设基座：禁止“陈述，补一句”的两分句公式；示例不是台词表
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const APP = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

const { pokeWakeDecision } = await import('../src/app.js');
const { buildStickerContext, buildStickerStrategyHint } = await import('../plugins/sticker/lib/stickers.js');

test('同一用户 10 分钟内重复拍：第一次唤醒，第二次只存档', () => {
  const T0 = 1_796_870_000_000;
  const wakeTimes = new Map();
  const userWakeTimes = new Map();
  const base = {
    pokeSelf: true,
    evSelfId: '999',
    operatorId: '123',
    chatKey: 'group:1',
    wakeTimes,
    limit: 8,
    userWakeTimes,
    userCooldownMs: 10 * 60 * 1000,
  };
  assert.equal(pokeWakeDecision({ ...base, now: T0 }).wake, true);
  const second = pokeWakeDecision({ ...base, now: T0 + 60_000 });
  assert.equal(second.wake, false);
  assert.equal(second.reason, 'user-cooldown');
  // 换一个人拍，仍然要正常唤醒
  assert.equal(pokeWakeDecision({ ...base, operatorId: '456', now: T0 + 61_000 }).wake, true);
  // 过了冷却，同一个人再拍可以重新唤醒
  assert.equal(pokeWakeDecision({ ...base, now: T0 + 600_001 }).wake, true);
});

test('表情候选：有备注/标签的排在只有 QQ 原始 desc 的前面', () => {
  const entries = [
    { id: 'a', desc: '你妈死了臭傻逼' },                       // raw desc only，ID 最靠前
    { id: 'b', desc: '沙比' },                                 // raw desc only
    { id: 'c', desc: '猫猫', localNote: '无语猫猫', tags: ['无语'] },
    { id: 'd', desc: '柴犬', localNote: '摆烂柴犬', tags: ['摆烂'] },
    { id: 'e', desc: '鸭子', localNote: '没空忧伤', tags: ['忙'] },
  ];
  const text = buildStickerContext(entries, 3, { rotatePeriodMin: 0, withId: true });
  const ids = [...text.matchAll(/id=([^\s]+)/g)].map((m) => m[1]).sort();
  assert.deepEqual(ids, ['c', 'd', 'e'], '有备注/标签的三张应优先进入候选');
  // 不是内容过滤：有备注的不够时，只有 desc 的仍然可以出现
  const mixed = buildStickerContext(entries, 5, { rotatePeriodMin: 0, withId: true });
  assert.match(mixed, /id=a/);
  assert.match(mixed, /id=b/);
});

test('表情策略：同一张一天最多 2~3 次', () => {
  const hint = buildStickerStrategyHint(2, {});
  assert.match(hint, /同一张一天最多 2~3 次/);
});

test('人设基座：禁止“陈述，补一句”的两分句公式，并点名示例不是台词表', () => {
  const src = read('src/personas.js');
  assert.match(src, /两分句公式/);
  assert.match(src, /一条消息最多一个逗号/);
  assert.match(src, /示例里的字眼别反复用/);
});
