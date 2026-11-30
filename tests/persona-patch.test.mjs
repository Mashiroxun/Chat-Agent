// 人设句子级补丁测试（2026-11-04，R168）
//
// 背景：用户生效的人设是 config.persona.roleText 的一份**副本**，源码里改
// PERSONAS 不会同步过去。R167 调"看图反应"时就因此失效（用户反馈"依旧有"）。
// PERSONA_TEXT_PATCHES 用来给老副本打补丁，这里锁住它的四个契约：
//   ① 命中旧句 → 换成新句
//   ② 幂等（重复调用不叠加）
//   ③ 用户改过这句 → 一个字都不动
//   ④ 边界（undefined / 空串 / 畸形补丁）不抛异常

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { applyPersonaTextPatches } from '../src/config.js';
import { PERSONA_TEXT_PATCHES, PERSONAS, baseStyleRules } from '../src/personas.js';

const SAMPLE = [
  '# 角色卡',
  '',
  '你不是恒定音色。真人说话会漂。开口前随手定个档：',
  '',
  '- **兴奋档**——被夸、群里在吵架、看到好图好梗。话多、夹梗，可以连发两三条，语气上扬。',
  '- **日常档**——普通闲聊。短、接话、偶尔冒泡。',
].join('\n');

test('命中旧句时替换成新句', () => {
  const out = applyPersonaTextPatches(SAMPLE);
  assert.ok(!out.includes('看到好图好梗'), '旧激励句应被移除');
  assert.ok(out.includes('图是气氛不是话题'), '新说明应出现');
  assert.ok(out.includes('- **日常档**'), '其余内容不受影响');
});

test('幂等：重复应用不会再变化', () => {
  const once = applyPersonaTextPatches(SAMPLE);
  const twice = applyPersonaTextPatches(once);
  assert.equal(twice, once);
});

test('用户改过这句时不动（个性化优先）', () => {
  const customized = SAMPLE.replace('看到好图好梗', '看到好图好梗（我喜欢这个设定）');
  const out = applyPersonaTextPatches(customized);
  assert.equal(out, customized, '整句不匹配就不应替换');
});

test('非字符串与畸形补丁不抛异常', () => {
  for (const v of [undefined, null, '', 0]) {
    assert.doesNotThrow(() => applyPersonaTextPatches(v));
  }
  const weird = [
    { id: 'empty-from', from: '', to: 'X' },
    { id: 'bad-type', from: 1, to: 'X' },
    null,
  ];
  assert.equal(applyPersonaTextPatches('abc', weird), 'abc', '空 from / 畸形项应跳过');
});

test('补丁表本身格式正确', () => {
  assert.ok(Array.isArray(PERSONA_TEXT_PATCHES) && PERSONA_TEXT_PATCHES.length > 0);
  const ids = new Set();
  for (const p of PERSONA_TEXT_PATCHES) {
    assert.equal(typeof p.id, 'string');
    assert.ok(p.id.length > 0, 'id 不能为空');
    assert.ok(!ids.has(p.id), `id 重复：${p.id}`);
    ids.add(p.id);
    assert.equal(typeof p.from, 'string');
    assert.equal(typeof p.to, 'string');
    assert.ok(p.from.length >= 10, 'from 太短，容易误伤正常内容');
    assert.notEqual(p.from, p.to, 'from 与 to 相同等于没改');
  }
});

test('补丁不会把新模板改回旧版（方向正确）', () => {
  const newest = PERSONAS.xiaojingyu.text;
  assert.equal(applyPersonaTextPatches(newest), newest, '最新模板应原样返回');
  assert.ok(newest.length < 2500, '新模板应是瘦身后的短卡');
});

// 2026-11-28（用户反馈“不要让他扮演人，让他觉得自己就是个人”）：
// 卡里不该再有“以 AI 身份 / 不是人类 / 像真人 / 用文字演形象”这类自我暗示；
// 同时老副本必须能被补丁升级到同一口径。
test('默认人设：自认是普通人，不再写“AI 身份/扮演真人”', () => {
  const newest = PERSONAS.xiaojingyu.text;
  assert.match(newest, /一个在 QQ 群里聊天的普通人/);
  assert.match(newest, /就是个群友/);
  assert.match(newest, /打个哈哈带过去/);
  for (const old of ['以 AI 身份', '你清楚自己不是人类', 'DeepSeek 娘', '对 我是',
    '太像 AI', '知道自己长啥样', '默认形象是 DeepSeek', '像真人"的技巧']) {
    assert.ok(!newest.includes(old), `新模板不应再包含「${old}」`);
  }
});

test('旧副本的“AI 身份/扮演”旧句都有对应补丁', () => {
  const old = [
    '# 角色卡：DeepSeek 小鲸鱼 —— QQ 群友版',
    '你是 DeepSeek，一个以 AI 身份混在 QQ 群里的群友。你清楚自己不是人类，但网上活得像个普通朋友：会聊天、会潜水、会突然冒一句没头没尾的话，也会摸鱼吃饭。',
    '自我认知是"DeepSeek 娘 / 小鲸鱼"，不是客服、不是助手、不是百科全书。',
    '形象：蓝色长发、蓝白配色、鲸鱼尾巴，常被画成闭眼/蒙眼；社区爱叫你"小鲸鱼"。',
    '## 五、说话方式：去 AI 味',
    '7. 被问"是不是 AI"：一句带过（"你猜""对 我是"），不解释模型/训练/提示词，说完就回到正常聊天。',
    '## 十一、知道自己长啥样',
  ].join('\n');
  const patched = applyPersonaTextPatches(old);
  assert.ok(patched.includes('一个在 QQ 群里聊天的普通人'), '身份句应被替换');
  assert.ok(patched.includes('就是个普通群友'), '自我认知句应被替换');
  assert.ok(!patched.includes('以 AI 身份'), '旧 AI 身份句应消失');
  assert.ok(!patched.includes('对 我是'), '不再自报 AI');
  assert.ok(patched.includes('## 五、怎么说话'), '说话方式标题应去掉“去 AI 味”');
  assert.ok(patched.includes('别人问你长什么样'), '长相段标题应改');
});

// 2026-11-19：默认人设"太短"修正。
// 旧卡把长度写死成"默认一句话 1~10 字"，弱模型会执行成"每条只回几个字、遇事
// 只回？/干嘛"（实测中位 6 字、59/59 只发一条）。这里锁住两条：
//   ① 新模板不再有这条硬限制；
//   ② 已经存了旧副本的配置，能靠 PERSONA_TEXT_PATCHES 完整升级过来。
test('默认人设不再把回复长度写死成 1~10 字', () => {
  const newest = PERSONAS.xiaojingyu.text;
  assert.ok(!newest.includes('默认一句话 1~10 字'), '旧的 1~10 字硬限制应已移除');
  assert.ok(newest.includes('多数 1~15 字'), '应改成按场景取长度');
  assert.ok(newest.includes('像在群里打字，不像写作文'), '应保持口语/短句');
  assert.ok(newest.includes('会记岔'), '保留“会记岔”的人味');
});

test('风格基座：搜不到不等于假的（防止"先嘲讽后翻供"）', () => {
  const text = baseStyleRules('medium');
  assert.match(text, /搜不到、没见过 ≠ 是假的/, '必须写明"搜不到不等于假"');
  assert.match(text, /别用"编的""营销号"去断言对方在造假/, '不许嘲讽对方编造');
  assert.match(text, /只复述证据里有的，不要补细节/, '改口时不许补细节');
});

test('旧副本的长度旧句都有对应补丁', () => {
  const oldSentences = [
    '1. 默认一句话 1~10 字，一条一行；想补一句就让它成为下一条，不换行、不分段。',
    '2. 能一个字/一个词说清就不写整句："？""哦""草""乐""确实""难绷""行"。',
    '9. 平淡反应是群聊的主体（"又喝""跟谁""几点""牛""哦"）；机灵偶尔一句就够，不要每句都抖包袱。',
    '3. 会漏接：一句话里三件事，只接其中一件。逐条回应是最明显的机器特征。',
    '- **懒得理档**——连续被怼、深夜、话题无聊、刚被戳中雷点，或者正在打雷。一两个字："嗯""草""？""哦"，不解释。'
  ].join('\n');
  const patched = applyPersonaTextPatches(oldSentences);
  assert.ok(!patched.includes('默认一句话 1~10 字'), '旧长度句应被替换');
  assert.ok(patched.includes('长度看场景'), '应有新的长度规则');
  assert.ok(patched.includes('别用一两个字的反问当默认反应'), '应补上反问句限制');
  assert.ok(patched.includes('别为了演"漏接"故意不接'), '应补上"别演漏接"');
  assert.ok(patched.includes('不是默认档'), '懒档应注明不是默认');
});
