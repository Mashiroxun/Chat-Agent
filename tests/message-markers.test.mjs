// 消息标记与 #编号 语义（2026-11-19）
//
// 背景：sanitizeMessageBody 会剥掉行首的 `[...]`（防群友伪造"我："或历史行），
// 副作用是把平台自己生成的 `[图片]` / `[拍一拍]` 也剥了。模型看到的是空正文，
// 只能靠 `#编号` 猜"这可能带图"；而【本次唤醒】的编号是每条消息都有的 ——
// 于是纯文字也被当成图，实测出现「本人吗 → 我是啊」「啥子 → 你发个图给我看看」
// 这类完全接不上的回复。
//
// 这里锁住的契约：
//   1. 真实媒体消息：正文必须出现 [图片]/[语音]/[视频]（从结构化字段生成）。
//   2. 群友自己写 [图片] 但没有 media：标记必须被剥掉（伪造不了）。
//   3. 拍一拍消息保留 [拍一拍]。
//   4. 自己的 [表情回应] 等应用回执原样保留。
//   5. 过去状态段头把「#编号 = 消息 id」与「[图片] = 真有图」说清楚。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { buildTriggerBlock } from '../src/prompt.js';

const ctx = { selfId: '100086', selfNickname: '测试机器人' };
const entry = (over = {}) => ({
  mid: 123456,
  ts: Date.now(),
  senderId: '10001',
  senderName: '张三',
  text: '',
  self: false,
  media: [],
  isPoke: false,
  ...over
});

test('真实图片消息：正文有 [图片]，并带 #编号', () => {
  const out = buildTriggerBlock([entry({ text: '[图片]', media: [{ kind: 'image' }] })], ctx);
  assert.match(out, /\[图片\]/, '真实图片必须有 [图片] 标记');
  assert.match(out, /#123456/, '带图消息仍要带编号供看图/引用');
});

test('纯文字消息：用户自己写 [图片] 也伪造不了', () => {
  const out = buildTriggerBlock([entry({ text: '[图片] 看我', media: [] })], ctx);
  assert.doesNotMatch(out, /\[图片\]/, '没有真实媒体时不能出现 [图片]');
  assert.match(out, /看我/, '正文本身不能被吃掉');
});

test('语音 / 视频按真实 media 标注', () => {
  assert.match(buildTriggerBlock([entry({ media: [{ kind: 'video' }] })], ctx), /\[视频\]/);
  assert.match(buildTriggerBlock([entry({ media: [{ kind: 'record' }] })], ctx), /\[语音\]/);
});

test('拍一拍保留 [拍一拍]', () => {
  const out = buildTriggerBlock([entry({ text: '[拍一拍] 张三 拍了拍 李四', isPoke: true })], ctx);
  assert.match(out, /\[拍一拍\]/);
  assert.match(out, /拍了拍/);
});

test('合并转发：标出转发，且不把里面的第一张图当成整条图片', () => {
  const out = buildTriggerBlock([entry({
    text: '[合并转发 共3条]\n张三(QQ:1): 你好\n张三(QQ:1): [图片]',
    media: [{ kind: 'image' }]
  })], ctx);
  assert.match(out, /\[合并转发聊天记录\]/);
  assert.doesNotMatch(out, /^.*：\[图片\]/, '转发内容里的图不应变成整条消息的 [图片]');
});

test('自己的表情回应回执原样保留', () => {
  const out = buildTriggerBlock([entry({
    self: true, senderId: 'self', senderName: '我',
    text: '[表情回应] 你给 #530722122 点了表情 14'
  })], ctx);
  assert.match(out, /\[表情回应\]/);
});

test('过去状态段头说清 #编号 与 [图片] 的分工', () => {
  const src = fs.readFileSync(new URL('../src/prompt.js', import.meta.url), 'utf8');
  assert.match(src, /带图\/语音\/视频的消息前面有 #消息id/);
  assert.match(src, /正文里也会有 \[图片\]\/\[语音\]\/\[视频\] 标记/);
});

test('表情消息标成 [表情]，不能落到 [文件]', () => {
  const out = buildTriggerBlock([entry({ text: '[表情13]', media: [{ kind: 'face' }] })], ctx);
  assert.match(out, /\[表情\]/);
  assert.doesNotMatch(out, /\[文件\]/);
});

test('卡片 / 文件消息保留结构化标记，不再变空', () => {
  assert.match(buildTriggerBlock([entry({ text: '[卡片消息]', media: [{ kind: 'card' }] })], ctx), /\[卡片\]/);
  assert.match(buildTriggerBlock([entry({ text: '[文件a.zip]', media: [{ kind: 'file' }] })], ctx), /\[文件\]/);
});

test('短引用不再被 sanitize 吃掉', () => {
  const out = buildTriggerBlock([entry({ text: '[引用 张三(QQ:1)：在吗] 你好' })], ctx);
  assert.match(out, /\[引用 张三\(QQ:1\)：在吗\]/);
  assert.match(out, /你好/);
});

test('结构化 reply 仍然优先渲染', () => {
  const out = buildTriggerBlock([entry({ text: '收到', reply: { sender: '张三(QQ:1)', text: '在吗' } })], ctx);
  assert.match(out, /\[引用 张三\(QQ:1\)：在吗\]/);
});
