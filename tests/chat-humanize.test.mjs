// 2026-11-27：AI 发言“像人”的两层约束。
//
// ① 生成侧：baseStyleRules 最前面加一段最高优先级的发送前自检；
// ② 发送侧：humanizeChatText 做确定性的去 AI 味清洗（不改写正文、不碰代码）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { humanizeChatText, mdToPlain } from '../src/md-to-plain.js';
import { baseStyleRules } from '../src/personas.js';

test('风格基座：最高优先级的“像人说话”自检在最前面', () => {
  const text = baseStyleRules('medium');
  assert.match(text, /【像人说话（最高优先级）】/);
  assert.match(text, /禁止三连金句/);
  assert.match(text, /这账算得明白/);
  assert.match(text, /不写旁白\/文案腔/);
  assert.match(text, /感情\/钱开玩笑，接梗就行/);
  assert.match(text, /允许平淡、不完整、说半句/);
  assert.match(text, /【群聊不是乙女\/客服】/);
  assert.match(text, /不亲密推进/);
  assert.match(text, /不开放式邀请收尾/);
  assert.match(text, /分点\/标题\/加粗/);
  assert.match(text, /接话带一个具体信息/);
  assert.match(text, /说完就停/);
  assert.match(text, /被叫到也只需给一个反应/);
  assert.doesNotMatch(text, /必须回应|回应义务/);
  assert.ok(text.indexOf('【像人说话（最高优先级）】') < text.indexOf('【群聊不是乙女/客服】'), '像人说话要排在最前');
  assert.ok(text.indexOf('【群聊不是乙女/客服】') < text.indexOf('【说话与分寸】'), '必须排在说话与分寸之前');
});

test('发送前清洗：乙女味动作/停顿/邀请收尾', () => {
  assert.equal(humanizeChatText('今天好累（笑）'), '今天好累');
  assert.equal(humanizeChatText('*歪头* 你说呢'), '你说呢');
  assert.equal(humanizeChatText('早点睡。如果你愿意，我可以陪你聊聊。'), '早点睡');
  assert.equal(humanizeChatText('好耶~'), '好耶');
  assert.equal(humanizeChatText('真的吗……'), '真的吗…');
});

test('发送前清洗：正常的帮忙邀请不能被吃成空串', () => {
  // 2026-11-28：旧规则把“要不要我帮你…/我可以陪你…”当开放式邀请整条删掉，
  // 真实的帮忙邀请会变成空消息。现在只删“已说完一句之后”的乙女/客服尾巴。
  assert.equal(humanizeChatText('要不要我帮你带饭'), '要不要我帮你带饭');
  assert.equal(humanizeChatText('我可以陪你打一把'), '我可以陪你打一把');
  assert.equal(humanizeChatText('需要的话叫我'), '需要的话叫我');
  assert.equal(humanizeChatText('你先睡。要不要我帮你带饭'), '你先睡。要不要我帮你带饭');
  assert.equal(humanizeChatText('如果你愿意，我们周末去爬山'), '如果你愿意，我们周末去爬山');
  assert.equal(humanizeChatText('如果你愿意，我可以陪你打游戏'), '如果你愿意，我可以陪你打游戏');
});

test('发送前清洗：乙女/客服式收尾仍然删掉', () => {
  assert.equal(humanizeChatText('如果你愿意，我可以陪你聊聊'), '');
  assert.equal(humanizeChatText('想聊的话随时找我'), '');
  assert.equal(humanizeChatText('随时找我'), '');
  assert.equal(humanizeChatText('早点睡。随时找我'), '早点睡');
  assert.equal(humanizeChatText('早点睡。需要的话随时找我'), '早点睡');
});

test('发送前清洗：客服开场/结尾、重复标点、短句句号', () => {
  assert.equal(humanizeChatText('当然可以，我看看'), '我看看');
  assert.equal(humanizeChatText('好的，我看看'), '我看看');
  assert.equal(humanizeChatText('好的'), '好的', '单独一句“好的”不能被吃掉');
  assert.equal(humanizeChatText('今天天气不错。'), '今天天气不错', '40 字内单行去句末句号');
  assert.equal(humanizeChatText('好的。。。'), '好的');
  assert.equal(humanizeChatText('希望这个回答对你有帮助'), '');
  assert.equal(humanizeChatText('结论就是这样。希望对你有帮助。'), '结论就是这样');
});

test('发送前清洗：AI 自报与论文式连接词', () => {
  assert.equal(humanizeChatText('作为AI，我不能这样做'), '我不能这样做');
  assert.equal(humanizeChatText('我只是个程序'), '');
  assert.equal(humanizeChatText('我没有真实情感，但我会听'), '但我会听');
  assert.equal(humanizeChatText('由此可见，这个不行'), '这个不行');
  assert.equal(humanizeChatText('首先，这个不行。其次，太贵了。'), '这个不行。太贵了');
  assert.equal(humanizeChatText('总之，先这样'), '先这样');
  assert.equal(humanizeChatText('最后他还是走了'), '最后他还是走了', '正文里的“最后”不能删');
});

test('发送前清洗：去亲密动作词和共情套话', () => {
  assert.equal(humanizeChatText('我理解你的感受'), '懂');
  assert.equal(humanizeChatText('抱抱，早点睡'), '早点睡');
  assert.equal(humanizeChatText('乖'), '');
  assert.equal(humanizeChatText('乖你个头'), '乖你个头', '“乖你个头”是玩梗，不能削成“你个头”');
});

test('发送前清洗：书面语/汇报腔改成口语', () => {
  assert.equal(humanizeChatText('这个我记下了'), '记住了');
  assert.equal(humanizeChatText('这条我认，下次注意'), '行 我认，下次注意');
  assert.equal(humanizeChatText('我理解你的意思'), '懂了');
  assert.equal(humanizeChatText('我明白了。'), '懂了');
  assert.equal(humanizeChatText('你说得对，就按这个来'), '确实，就按这个来');
  assert.equal(humanizeChatText('我会注意的'), '好');
  assert.equal(humanizeChatText('我记下了'), '记住了');
});

test('发送前清洗：削掉三连金句的总结尾巴', () => {
  assert.equal(
    humanizeChatText('四万分得肝到吐，一颗子弹的事，这账算得明白'),
    '四万分得肝到吐，一颗子弹的事'
  );
  assert.equal(humanizeChatText('算了，这就是现实'), '算了');
  assert.equal(humanizeChatText('不去了，说白了'), '不去了');
  assert.equal(humanizeChatText('四万分得肝到吐 一颗子弹的事 这账算得明白'), '四万分得肝到吐 一颗子弹的事');
  assert.equal(humanizeChatText('说白了，我不想去'), '说白了，我不想去', '正文里的“说白了”不能删');
});

test('发送前清洗：感情/钱旁白判词降级成人话', () => {
  assert.equal(humanizeChatText('复合理由是豪 这感情挺务实'), '啊这');
  assert.equal(humanizeChatText('他分手了，这感情挺现实'), '啊这');
  assert.equal(humanizeChatText('这社会真现实'), '这社会真现实', '不涉及感情/钱，不硬改');
  assert.equal(humanizeChatText('今天好累'), '今天好累');
});

test('发送前清洗：非代码文本去行首 bullet/编号，代码不动', () => {
  assert.equal(humanizeChatText('• 第一点\n• 第二点'), '第一点\n第二点');
  assert.equal(humanizeChatText('1. 第一\n2. 第二'), '第一\n第二');
  const code = 'const a = 1;\nif (a) { return; }';
  assert.equal(humanizeChatText(code), code, '代码行首/标点不能被改');
});

test('mdToPlain 仍然负责 Markdown 基础转换', () => {
  assert.equal(mdToPlain('**加粗** 和 `code`'), '加粗 和 code');
  assert.equal(mdToPlain('- a\n- b'), '• a\n• b');
});

test('回应义务去客服化：保留“至少一个反应”，去掉“必须回应/服务到位”', () => {
  const prompt = fs.readFileSync('src/prompt.js', 'utf8');
  assert.match(prompt, /至少给一个反应/);
  assert.doesNotMatch(prompt, /按【回应义务】必须回应/);
  const personas = fs.readFileSync('src/personas.js', 'utf8');
  assert.match(personas, /no-service-obligation-2026-11-27/);
  assert.match(personas, /不用展开，也不用服务到位/);
  const cross = fs.readFileSync('plugins/mem-layered/lib/crossturn.js', 'utf8');
  assert.doesNotMatch(cross, /别复读同一句/, '跨轮材料不能带命令词');
  assert.match(cross, /【跨轮】/, '跨轮事实段仍在');
});
