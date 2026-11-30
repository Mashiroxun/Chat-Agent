// 2026-11-27：软件首页「更新报告」补齐回归。
// 真实执行 STAGE_CHANGELOG 数组，确认 11-24 之后漏写的修复已经写进当前版本。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(APP, 'ui/app/14-chrome.js'), 'utf8');

const m = src.match(/var STAGE_CHANGELOG = (\[[\s\S]*?\n  \]);/);
assert.ok(m, '找不到 STAGE_CHANGELOG 数组');
const changelog = new Function(`return ${m[1]};`)();

test('首页更新报告：当前版本日期已推到 11-27，让关过报告的人重新看到', () => {
  assert.equal(changelog[0].version, '0.4.9.6');
  // 关闭标记是 version|date：只要日期不早于 11-27，关过报告的人就会重新看到。
  assert.match(changelog[0].date, /^\d{4}-\d{2}-\d{2}$/, '日期必须是 YYYY-MM-DD');
  assert.ok(changelog[0].date >= '2026-11-27', `当前版本日期 ${changelog[0].date} 不能早于 2026-11-27`);
  assert.ok(changelog[0].items.length >= 40, '新补的条目应合并进当前版本');
});

test('首页更新报告：11-24 之后漏写的修复都已补上（真实数组）', () => {
  const items = changelog[0].items.join('\n');
  const missingMarkers = [
    ['令牌明文', '令牌不再明文发给页面'],
    ['IME 尾随回车', '中文输入法选完候选词'],
    ['多标签旧配置回滚', '两个标签页接连改设置'],
    ['壁纸 id 字符', '方括号、花括号'],
    ['工具集时钟回拨', '电脑时间被自动校准'],
    ['熔断代际', '旧调用成功又把停用状态'],
    ['请求体形状', '异常格式的数据'],
    ['价格布尔', '布尔值当成价格'],
    ['OneBot 锚点', '在线时长被重新计时'],
    ['SSRF IPv6', '特殊写法的本机地址'],
    ['zip GBK / 会话路径', 'GBK 编码的文件名'],
    ['市场 502 / 账号', '非标准错误内容'],
    ['桌宠时钟回拨', '桌宠在电脑时间回拨'],
    ['记忆跨群', '未指定会话时不再跨群翻找'],
    ['ReDoS / 发版基线', '灾难性正则'],
    ['allowlist 竞态 / 弹窗死锁', '白名单开关']
  ].filter(([, marker]) => !items.includes(marker)).map(([label]) => label);
  assert.deepEqual(missingMarkers, [], `未补进首页更新报告的修复：${missingMarkers.join('、')}`);

  // 面向用户的口径：每条都要有 修复/优化/新增/安全 前缀，不写内部术语
  for (const s of changelog[0].items) assert.match(s, /^(修复|优化|新增|安全) /);
  assert.ok(!items.includes('configReloadSeq') && !items.includes('makeBodyOf'));
});

test('首页更新报告：源码独立复核发现的 11-28 漏项已补上（真实数组）', () => {
  const items = changelog[0].items.join('\n');
  const missingMarkers = [
    ['添加会话清空白名单', '配置没加载好就点添加'],
    ['添加会话弹窗叠开 / 计数', '连点「+」会叠出两个'],
    ['卡片列表勾选保留', '重新拉取不会清掉已勾选项'],
    ['白名单选择器存量项', '退过的群、预加群'],
    ['会话筛选互斥分类', '按最新一次状态互斥分类'],
    ['重复提醒规则', '每周 20:00'],
    ['跨群消息编号', '不同群的消息可能编号相同'],
    ['长群名片 @', '群名片特别长'],
    ['记忆合并丢印象', '两条记忆合并后'],
    ['唤醒重试标志', '手动喊机器人时若正忙'],
    ['连接超时丢图', '网络根本连不上时发图片'],
    ['长提醒重复分片', '长提醒分片中途失败重试'],
    ['热重载工具消失', '热重载插件后机器人工具大批消失'],
    ['导入超大目录', '超大或层级很深的目录'],
    ['备注改名显示名', '同一人在上下文里冒出新旧两个名字'],
    ['预发布版更新判断', '测试版更新判断反了'],
    ['方括号标记剥壳', '自己的归档标记原样保留'],
    ['拍一拍超时重发', '拍一拍超时重试']
  ].filter(([, marker]) => !items.includes(marker)).map(([label]) => label);
  assert.deepEqual(missingMarkers, [], `未补进首页更新报告的 11-28 用户可感知修复：${missingMarkers.join('、')}`);
});

test('首页更新报告：交接单两批 BugFix 的用户可感知变化已补上（真实数组）', () => {
  const items = changelog[0].items.join('\n');
  const missingMarkers = [
    ['两道安全闸同规则', '两道安全闸用同一套规则'],
    ['基文件漂移退回重提', '基文件一变就退回重新提案'],
    ['多文件自动修复', '配套文件一起带上验证'],
    ['升级备份目录', '备份与回滚用同一处已校验的目录名'],
    ['开发工单跨轮提醒与截图', '上一轮「工具快用完、请收尾」提醒'],
    ['升级目录链接与保留名', 'con/nul 这类名字'],
    ['体检数据目录与原子落地', '扫不到会话却报'],
    ['桌宠自动陪伴与交接', '静默停止自动陪伴']
  ].filter(([, marker]) => !items.includes(marker)).map(([label]) => label);
  assert.deepEqual(missingMarkers, [], `未补进首页更新报告的交接单修复：${missingMarkers.join('、')}`);
});
