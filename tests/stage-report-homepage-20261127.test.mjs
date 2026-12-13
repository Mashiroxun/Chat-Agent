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
// 2026-12-08：0.4.9.7 拆成「12-08 最新 12 条 + 12-07 历史 144 条」两个条目，
// 旧断言按整个 0.4.9.7 版本聚合，避免拆条后历史标记找不到。
const v497Items = changelog
  .filter((c) => c.version === '0.4.9.7')
  .flatMap((c) => c.items || [])
  .join('\n');

test('首页更新报告：同一天内追加内容也能让关过报告的人重新看到', () => {
  // 关闭标记是 version|date|内容指纹：date 改不动（今天还是今天）时，
  // 只加 items 也必须触发一次重看，否则点过 × 的人永远看不到新增条目。
  assert.match(src, /var fingerprint = rows\[0\]\.items\.length \+ ':' \+ firstLen \+ ':' \+ lastLen;/,
    '指纹须由条目数与首末条长度组成');
  assert.match(src, /stamp = rows\[0\]\.version \+ '\|' \+ rows\[0\]\.date \+ '\|' \+ fingerprint;/,
    'stamp 须包含内容指纹');
  // 用长度而不是 slice 文本，避免把中文 / emoji 切成孤立代理
  assert.ok(!/lastItem\.slice\(-24\)/.test(src), '不得用文本切片做指纹');
});

test('首页更新报告：当前版本从 0.4.9.7 重新起账，0.4.9.6 留作历史', () => {
  assert.equal(changelog[0].version, '0.4.9.7');
  // 关闭标记是 version|date：日期变化 / 版本变化都会让关过报告的人重新看到。
  assert.match(changelog[0].date, /^\d{4}-\d{2}-\d{2}$/, '日期必须是 YYYY-MM-DD');
  assert.ok(changelog[0].date >= '2026-12-04', `当前版本日期 ${changelog[0].date} 不能早于 2026-12-04`);
  assert.ok(changelog[0].items.length >= 8, '0.4.9.7 的改动要列进当前版本');
  // 本意是拦住"把 0.4.9.6 的 210 条整块并进来"。2026-12-04 追加 UI 补修到 43 条时
  // 阈值从 40 放宽到 60；2026-12-06 全模块深度审计又追加 16 条到 87 条，放宽到 120。
  // 与 210 仍有量级差距，误并整块仍会被这条拦住。
  // 2026-12-06：0.4.9.7 是「重新起账」版本，累积了 12-04 ~ 12-06 三轮大改动
  //   （UI 交互补修 + 后端深度审计 + 独立复核），条目已到 118 条。
  // 2026-12-11：又追加 12-10 的 10 条（多开端点隔离 / 自然风格 / 配色 / a11y /
  //   Claude 缓存 / 入场动画统一等），单条到 202 项。stage-report-20261207 明确
  //   要求 0.4.9.7 保持单条，不再拆同版本条目。
  // 2026-12-11 晚：再追加多账号 / 账号管理 / 右栏空白等 14 条，单条到 216 项。
  //   2026-12-11 深夜：四轮审查修复再追加 9 条（令牌假成功 / 自回显 / 切号卡顿 /
  //   缓存单价 0 / 停用扩展 / 协议端假运行 / BOM 工单 / 多屏选屏 / 屏蔽文案）→ 225 项。
  //   2026-12-12：会话设置右栏空白 + 日志级别修复再 +2 → 227 项。
  //   2026-12-13：市场重画保滚动 + 记忆整理跨会话再 +2 → 229 项；
  //   交接单 12 组修复再 +12 → 241 项。
  //   0.4.9.7 合法条目数已超过 0.4.9.6 的 210 条，旧阈值 210 失去区分度；
  //   阈值放宽到 260 —— 仍能拦住“把 0.4.9.6 整块再并一遍”（241 + 210 = 451）。
  assert.ok(changelog[0].items.length < 260, '0.4.9.6 的 210 条不能再整块并进 0.4.9.7');
  const v496 = changelog.find((c) => c.version === '0.4.9.6');
  assert.ok(v496, '0.4.9.6 的历史报告必须原样保留');
  assert.equal(v496.date, '2026-11-29');
  assert.ok(v496.items.length >= 200, '0.4.9.6 的完整条目不能被 0.4.9.7 吞掉');
});

test('首页更新报告：0.4.9.7 的拍一拍/弹窗/桌宠/更新/用量修复都已列出', () => {
  const items = v497Items;
  for (const marker of ['拍一拍', '无限弹窗', '用量页', '桌宠对话', '机器人换号', '附件', '目标版本', 'EPERM', 'emoji']) {
    assert.ok(items.includes(marker), `0.4.9.7 缺条目：${marker}`);
  }
});

test('首页更新报告：2026-12-06 全模块深度审计的修复已列出', () => {
  const items = v497Items;
  for (const marker of ['全模块深度体检', '伪装写法', '完整 QQ 权限', '改写模型请求',
    '前缀缓存保活', '验证超时', '网络共享路径', '语音转文字', '重建分层记忆',
    '群发中途点停止', '内置技能', 'Electron']) {
    assert.ok(items.includes(marker), `0.4.9.7 缺 12-06 深度审计条目：${marker}`);
  }
});

test('首页更新报告：同类自激 / 重复触发专项已列出', () => {
  const items = v497Items;
  for (const marker of ['每 1.6 秒重拉', '错误页也会被当成', '每 10 分钟又叠',
    '每 5 分钟再叠', 'self_id 为 0', '按会话 + 事件去重', '对外动作',
    '同一个视频链接', '按会话占位 120 秒', '总预算压到 100 秒', '0 字节的 node.exe',
    '同一轮只让先发出', '3→6→…→60 秒', '每小时闪一次',
    '主动取消', '迟到的加载重试', '桌宠启动到一半', '更新助手在结果文件']) {
    assert.ok(items.includes(marker), `0.4.9.7 缺同类自激条目：${marker}`);
  }
});

test('首页更新报告：11-24 之后漏写的修复都已补上（0.4.9.6 历史块，真实数组）', () => {
  const v496 = changelog.find((c) => c.version === '0.4.9.6');
  const items = v496.items.join('\n');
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
  const v497All = changelog.filter((c) => c.version === '0.4.9.7').flatMap((c) => c.items || []);
  for (const s of [...v496.items, ...v497All]) assert.match(s, /^(修复|优化|新增|安全) /);
  assert.ok(!items.includes('configReloadSeq') && !items.includes('makeBodyOf'));
});

test('首页更新报告：源码独立复核发现的 11-28 漏项已补上（0.4.9.6 历史块，真实数组）', () => {
  const v496 = changelog.find((c) => c.version === '0.4.9.6');
  const items = v496.items.join('\n');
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

test('首页更新报告：交接单两批 BugFix 的用户可感知变化已补上（0.4.9.6 历史块，真实数组）', () => {
  const v496 = changelog.find((c) => c.version === '0.4.9.6');
  const items = v496.items.join('\n');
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
