// 2026-12-07：首页「更新报告」0.4.9.7 补齐三项切页流畅性修复。
// 锁定：日期、三条内容、追加在末尾（关闭指纹会变）、错误注释已修正、CHANGELOG 同步。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync('ui/app/14-chrome.js', 'utf8');
const changelog = fs.readFileSync('CHANGELOG.md', 'utf8');

const m = src.match(/var STAGE_CHANGELOG = (\[[\s\S]*?\n  \]);/);
assert.ok(m, '找不到 STAGE_CHANGELOG 数组');
const cl = new Function(`return ${m[1]};`)();
const latest = cl[0];
const items = latest.items;

// 追加前的末条（12-06 深度审计收尾那条），用于证明指纹会变。
const prevLast = '修复 存档连续写失败（磁盘满 / 被长期占用）超过约两分钟时，那批消息可能在退出时被漏掉、或被内存淘汰后从磁盘读到旧内容而消失；现在放弃自动重试后仍会在退出前最后写一次';

test('0.4.9.7 仍是单条，日期更新到 2026-12-13，最新 14 条置顶', () => {
  assert.equal(latest.version, '0.4.9.7', '补的是当前包版本');
  assert.equal(latest.date, '2026-12-13', '本轮改动要覆盖日期');
  // 2026-12-11 深夜四轮审查修复追加 9 条（令牌假成功/自回显吞消息/切号卡顿/
  // 缓存单价0/停用扩展仍可调用/协议端假运行/BOM工单卡死/多屏选屏/屏蔽文案）
  // → 216 + 9 = 225；12-12 补会话设置右栏空白 + 日志级别修复 2 条 → 227；
  // 12-13 补市场保滚动 + 记忆整理跨会话 2 条 → 229；再补交接单 12 组修复 → 241。
  // 前 14 条多账号置顶与末 3 条保持原位。
  assert.equal(items.length, 241, '0.4.9.7 仍是单条 241 项（216 + 四轮审查修复 9 条 + 12-12 两条 + 12-13 两条 + 交接单 12 组），不要拆成两个同版本条目');
  assert.equal(cl.filter((r) => r.version === '0.4.9.7').length, 1, '同版本只能有一个报告条目');
  assert.ok(items[0].includes('多账号支持'), '多账号支持要排在报告最前面');
  assert.ok(items[1].includes('设置 → 账号'), '账号管理页要置顶');
  assert.ok(items[2].includes('QQ 未登录'), '子账号 selfId/nickname 修复要置顶');
  assert.ok(items[3].includes('账号列表文件'), '注册表读失败/损坏修复要置顶');
  assert.ok(items[4].includes('反复只添加同一个'), '点 + 复用空壳修复要置顶');
  assert.ok(items[5].includes('停止 / 移除 / 切号'), '停止/移除/切号竞态修复要置顶');
  assert.ok(items[6].includes('保存并重连'), '账号页连接假保存修复要置顶');
  assert.ok(items[7].includes('该聊天的 N 次处理'), '右栏空白修复要置顶');
  assert.ok(items[8].includes('另一个账号的控制台'), '跨账号令牌隔离要置顶');
  assert.ok(items[9].includes('切号快路径'), '切号窗口状态修复要置顶');
  assert.ok(items[10].includes('默认单账号'), '默认单账号行为要置顶');
  assert.ok(items[11].includes('模型与搜索'), '设置信息架构调整要置顶');
  assert.ok(items[12].includes('不透明度'), '账号窗口不透明度隔离要置顶');
  assert.ok(items[13].includes('优雅落盘'), '退出优雅落盘修复要置顶');
  assert.ok(items.some((s) => s.includes('拍一拍')), '上一轮自然风格修复仍要保留');
  assert.ok(items.some((s) => s.includes('Claude')), '上一轮 Claude 缓存修复仍要保留');
  assert.ok(items.some((s) => s.includes('骨架')), '用量页骨架闪屏修复仍要保留');
  assert.ok(items.some((s) => s.includes('全站折叠区')), '上一轮普通 details 动画仍要保留');
  assert.ok(items.some((s) => s.includes('切换左侧聊天')), '上一轮右栏 incoming 仍要保留');
});

test('12-11 深夜四轮审查修复的 9 条已置顶且面向用户', () => {
  const markers = [
    ['令牌后可能骗你', '重新生成令牌假成功'],
    ['当成机器人自己说的', '同文本自回显吞群友消息'],
    ['切换账号明显更快', '隐藏窗口轮询 + force 合并'],
    ['缓存命中单价填成 0', '缓存单价 0 被吞'],
    ['关掉的扩展仍能被调用', 'plugin-tool 缺可用性闸'],
    ['停止后马上重启', '协议端 3 秒假报'],
    ['工单可能永远卡在回滚', 'BOM 校验'],
    ['多屏下桌宠看屏幕', '桌宠选屏'],
    ['右键成员即可全局屏蔽', '屏蔽文案'],
  ];
  for (const [marker, why] of markers) {
    assert.ok(items.slice(14, 23).some((s) => s.includes(marker)), `缺 12-11 深夜修复条目：${why}`);
  }
  assert.ok(items[23].includes('会话设置右栏可能整片空白'), '12-12 右栏空白修复要紧跟其后');
  assert.ok(items[24].includes('日志级别'), '12-12 D4A-1 日志级别修复要在右栏空白之后');
  assert.ok(items[25].includes('技能 / 插件市场翻到很下面'), '12-13 市场保滚动修复要紧跟其后');
  assert.ok(items[26].includes('一个群正在整理记忆'), '12-13 记忆整理跨会话修复要紧跟其后');
  assert.ok(items[27].includes('导入或回滚存档可能丢数据'), '交接单数据安全修复要置顶');
  assert.ok(items[28].includes('导入累计统计后回滚'), '累计统计回滚修复要置顶');
  assert.ok(items[38].includes('移除账号时如果隔离目录'), '交接单最后一组修复要在置顶区');
});

test('三项 UI 流畅性变化仍在 0.4.9.7 末尾', () => {
  const tail = items.slice(-3);
  assert.match(tail[0], /^优化 记忆页切页不再整块重建/, '第 1 条：记忆页 quiet 短路');
  assert.match(tail[1], /^优化 左侧菜单切子项不再重播弹入动画/, '第 2 条：左侧菜单三组局部高亮');
  assert.match(tail[2], /^修复 技能 \/ 插件页切进来时顶部会跳一下/, '第 3 条：模块页顶部不再二次重建');
});

test('关闭指纹随条目变化，关过报告的人会重新看到一次', () => {
  assert.match(src, /rows\[0\]\.items\.length \+ ':' \+ firstLen \+ ':' \+ lastLen/,
    '指纹必须仍由条目数 + 首末条长度组成');
  assert.equal(items.length, 241, '条目数从 229 变成 241 → 指纹变了 → 重弹一次');
  assert.equal(items.includes(prevLast), true, '追加而非替换：原末条仍保留');
});

test('源码注释不再谎称「改完刷新界面即可」', () => {
  assert.equal(src.includes('改完刷新界面即可，不用重新打包'), false);
  assert.match(src, /改完必须重新打包才生效/);
});

test('CHANGELOG 同步记录了这一轮修复', () => {
  assert.match(changelog, /## 控制台像素对齐 \/ 交互统一与补动画（2026-12-08，不升版本号）/);
  assert.match(changelog, /## 页面切换重建收敛与更新报告补齐（2026-12-07，不升版本号）/);
  for (const key of ['memory-switch-quiet-20261207', 'chrome-ext-nav-quiet-20261207',
    'module-switch-topjump-20261207', 'stage-report-20261207']) {
    assert.match(changelog, new RegExp(`tests/${key}\\.test\\.mjs`), `CHANGELOG 应记录 ${key}`);
  }
});
