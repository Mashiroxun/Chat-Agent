// 「像人话」审计的纯函数规则回归。
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectStyleIssues, auditMessages } from '../src/style-audit.js';

const ids = (text) => detectStyleIssues(text).map((x) => x.id);

test('金句判词：精确句和变体都能抓到', () => {
  assert.ok(ids('四万分得肝到吐，一颗子弹的事，这账算得明白').includes('gold-quote'));
  assert.ok(ids('这就很难了，不过，这就是现实').includes('gold-quote'));
  assert.ok(ids('算了，说到底').includes('gold-quote'));
});

test('正文里的“说白了”不误判', () => {
  assert.ok(!ids('说白了，我不想去').includes('gold-quote'));
  assert.ok(!ids('我想吃面，加个蛋，多点葱').includes('gold-quote'));
});

test('正常的三段口语不能被当成金句', () => {
  assert.deepEqual(ids('来了来了，别催，这就倒过去'), []);
  assert.deepEqual(ids('行吧，19.9那个荤素四拼我认了，这价位确实打得住'), []);
  assert.deepEqual(ids('平台端自己抽风了，不是你的锅。把EA app整个退掉重开，或者等几分钟再点，这破平台经常这样'), []);
  assert.deepEqual(ids('行，那我也归你收着，反正尾巴甩不掉'), []);
  assert.deepEqual(ids('会啊，到时候请你吃顿好的，安慰费管够'), []);
});

test('真正的短判词仍然要抓到', () => {
  assert.ok(ids('就这么点事，也值得吵，这才叫离谱').includes('gold-quote'));
  assert.ok(ids('钱没了，人也没了，这就是现实').includes('gold-quote'));
});

test('AI 自报 / 论文连接词 / 客服腔 / 列表', () => {
  assert.ok(ids('作为AI，我不能这样做').includes('ai-self'));
  assert.ok(ids('首先，这个不行。其次，太贵了。').includes('essay'));
  assert.ok(ids('希望这个回答对你有帮助').includes('service'));
  assert.ok(ids('**重点**\n1. 第一点').includes('markdown'));
});

test('感情/钱旁白判词要单独抓', () => {
  assert.ok(ids('复合理由是豪 这感情挺务实').includes('social-judge'));
  assert.ok(ids('他分手了，这感情挺现实').includes('social-judge'));
  assert.ok(!ids('这社会真现实').includes('social-judge'), '不涉及感情/钱不误报');
});

test('正常群聊不该乱报', () => {
  assert.deepEqual(ids('今天好累'), []);
  assert.deepEqual(ids('四万分？一枪就没了'), []);
  assert.deepEqual(ids('咋了 45次那位'), []);
});

test('auditMessages：按规则/会话聚合，样本有上限', () => {
  const r = auditMessages([
    { chatKey: 'group:1', ts: 1, text: '作为AI，我不能这样做' },
    { chatKey: 'group:1', ts: 2, text: '今天好累' },
    { chatKey: 'group:2', ts: 3, text: '四万分得肝到吐，一颗子弹的事，这账算得明白' }
  ], { sampleLimit: 1 });
  assert.equal(r.total, 3);
  assert.equal(r.flagged, 2);
  assert.equal(r.byChat['group:1'], 1);
  assert.equal(r.byChat['group:2'], 1);
  assert.ok(r.byRule['ai-self'] >= 1);
  assert.ok(r.byRule['gold-quote'] >= 1);
  assert.equal(r.samples.length, 1);
});
