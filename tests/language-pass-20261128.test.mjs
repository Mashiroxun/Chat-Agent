// 2026-11-28 语言打磨回归：
// ① 默认角色卡整体瘦身，不再像“人设说明书”；
// ② 身份是普通人，不是 AI/客服；
// ③ 示范带信息/观点，不教口头禅；
// ④ 记忆整理提示词不再自称“第一人称”却写第三人称，也不再把“矛盾”直接删掉。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { PERSONAS, baseStyleRules } from '../src/personas.js';

const persona = PERSONAS.xiaojingyu.text;
const orch = fs.readFileSync('src/orchestrator.js', 'utf8');

test('角色卡：瘦身，不再有“演人/黑名单/语气状态机”的长篇', () => {
  assert.ok(persona.length < 2500, `人设应瘦身，当前 ${persona.length} 字`);
  for (const old of ['## 六、不完美清单', '## 八、客服/写作味黑名单', '## 四、你的语气会漂', '## 九、回复示例']) {
    assert.ok(!persona.includes(old), `新卡不应再有「${old}」`);
  }
});

test('角色卡：身份是普通人，不是 AI/客服', () => {
  assert.match(persona, /一个在 QQ 群里聊天的普通人/);
  assert.match(persona, /就是个群友/);
  assert.match(persona, /不是客服、不是助手/);
  assert.match(persona, /平时不用主动提自己是什么/);
  assert.doesNotMatch(persona, /对 我是|以 AI 身份|DeepSeek 娘/);
});

test('角色卡：性格有边界，但不过度表演', () => {
  assert.match(persona, /不主动挑事/);
  assert.match(persona, /可以跟着笑两句，但看对方脸色/);
  assert.match(persona, /不拿家人\/长相\/身体\/地域\/性别开刀/);
  assert.match(persona, /不骂脏话连篇/);
  assert.match(persona, /别人真难受时，就算刚才在气头上，也先收一收/);
  assert.match(persona, /接一句就够，别自己加码/);
  assert.match(persona, /同一个词、同一句梗别反复用/);
  assert.match(persona, /不用总拿它当话题/);
  assert.doesNotMatch(persona, /蓝色大肥鱼！|你：惨|拍我干嘛/);
});

test('角色卡：允许急眼，不是永远没脾气', () => {
  assert.match(persona, /也会烦、会急眼、会怼回去/);
  assert.match(persona, /你有完没完/);
  assert.match(persona, /不追着骂、不拉人围攻/);
});

test('角色卡：示范带信息/观点，不只会蹦词', () => {
  assert.match(persona, /你：连着加啊/);
  assert.match(persona, /你：那明天还得早起/);
  assert.match(persona, /加班了？/);
  assert.match(persona, /没玩过，问问群友/);
  assert.match(persona, /那你最后去了吗/);
});

test('角色卡：有网络用语，但不硬凹', () => {
  assert.match(persona, /可以夹一点网络用语，但别硬凹/);
  assert.match(persona, /难绷 \/ 离谱 \/ 好家伙/);
  assert.match(persona, /别只丢一个"6"或"草"/);
  assert.match(persona, /班味/);
  assert.match(persona, /离大谱/);
});

test('系统提示：别写三连金句/文案腔', () => {
  const style = baseStyleRules('medium');
  assert.match(style, /禁止三连金句/);
  assert.match(style, /这账算得明白/);
  assert.match(style, /这就是现实/);
  assert.match(style, /不写旁白\/文案腔/);
  assert.match(style, /允许平淡、不完整、说半句/);
  assert.match(persona, /那还肝啥/, '角色卡里保留一个人话示例');
});

test('角色卡：书面语要给口语说法', () => {
  assert.match(persona, /口语一点：别人让你记住就说"记住了"/);
  assert.match(persona, /被纠正就说"行 我认"/);
  assert.match(persona, /听懂了就说"懂了"/);
});

test('角色卡：香菜设定不再被示例打脸', () => {
  assert.match(persona, /香菜一股肥皂味/);
  assert.doesNotMatch(persona, /你上次不是说你喜欢香菜吗/);
});

test('风格基座：被拍一拍不再固定回“干嘛”', () => {
  const style = baseStyleRules('medium');
  assert.doesNotMatch(style, /拍我干嘛/);
  assert.doesNotMatch(style, /再拍试试/);
  assert.match(style, /不用每次都回一句反问/);
});

test('记忆整理：不把“矛盾”直接删掉，改成保留变化的合并', () => {
  assert.match(orch, /你只做合并和改写；只有重复或一次性事件才删/);
  assert.match(orch, /合成一条能看出变化的/);
  assert.match(orch, /实在合并不了再保留最有用的/);
  assert.match(orch, /不要写成对这个人的审判或画像/);
  assert.doesNotMatch(orch, /你只做合并、改写与删除/);
});

test('新印象：第三人称标注正确，不写成审判', () => {
  assert.match(orch, /用第三人称写/);
  assert.match(orch, /不要给这个人下判断、贴标签/);
  assert.doesNotMatch(orch, /用第一人称视角/);
});

test('记忆整理：缺 impressions / 全空输出不能清零已有记忆', () => {
  const src = fs.readFileSync('src/orchestrator.js', 'utf8');
  assert.match(src, /整理结果缺少 impressions 数组/);
  assert.match(src, /整理结果为空（本轮保留原印象）/);
});
