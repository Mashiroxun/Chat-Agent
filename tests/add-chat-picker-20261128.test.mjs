// 2026-11-28：添加会话弹窗的群列表从原生 select 改成卡片行，并支持一次勾选多个。
// 用户反馈：系统下拉里长群名被截成一条，群一多就要在系统下拉里滚，很难选；
// 而且一次只能加一个，太慢。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const js = fs.readFileSync('ui/app/14-chrome.js', 'utf8');
const css = fs.readFileSync('ui/06-stage.css', 'utf8');
const dialogsCss = fs.readFileSync('ui/05-dialogs.css', 'utf8');

test('添加会话：类型用两个按钮，不再用下拉', () => {
  assert.doesNotMatch(js, /<select[^>]*id="bp-add-kind"/, '类型不再用 select');
  assert.match(js, /id="bp-add-kind"[^>]*role="group"/, '两个按钮要有分组语义');
  assert.match(js, /data-kind="group"[^>]*aria-pressed="true"/, '群聊按钮默认选中');
  assert.match(js, /data-kind="private"[^>]*aria-pressed="false"/, '私聊按钮要有未选中语义');
  assert.match(js, /function setAddChatKind/, '切类型要同步按钮选中态');
  assert.match(js, /idLabel\.textContent = isPrivate\(\) \? 'QQ 号' : '群号'/, '切类型要更新 ID 标签');
  assert.match(dialogsCss, /\.seg--full\s*\{[^}]*width:\s*100%/, '两个按钮要铺满整行');
  assert.match(dialogsCss, /\.seg--full button\s*\{[^}]*height:\s*34px/, '按钮要和输入框等高');
  // 2026-12-09 晚：列表改成打开 / 切类型时自动拉取，按钮退化为「刷新」。
  assert.match(js, /function loadPickList/, '拉取要抽成可复用函数');
  assert.match(js, /loadPickList\(\);\s*\/\/ 同时预取另一类/, '打开弹窗要自动拉取');
  assert.match(js, /prefetchPickList\(true\)/, '打开时要预取另一类列表');
  assert.match(js, /function prefetchAddChatLists/, '打开会话设置时就要预取群 / 好友列表');
  assert.match(js, /addChatListCache/, '预取结果要缓存给弹窗复用');
  assert.match(js, /var pickFetchSeq/, '同一类型并发请求要按代次写缓存');
  assert.match(js, /addChatListCache\.at = Date\.now\(\)/, '弹窗拉到新数据后要刷新页面级缓存时间戳');
  assert.match(js, /var cacheFresh/, '超过 TTL 的页面级缓存不能直接当新鲜数据用');
  assert.match(js, /addChatListCache\.pending = true/, '预取进行中不能被当成新鲜缓存');
  assert.match(js, /!addChatListCache\.pending/, '预取中打开弹窗要走自己的加载');
  assert.match(js, /var addChatPrefetchSeq/, '旧预取不能清掉新预取的 pending');
  assert.match(js, /function addChatCacheFresh/, '缓存 TTL 要时钟回拨安全');
  assert.match(js, /pullBtn\.addEventListener\('click', function \(\) \{ loadPickList\(true\); \}\)/, '按钮保留手动刷新');
  assert.match(js, /正在拉取/, '自动拉取期间要有加载提示');
  // 2026-12-09 晚：切类型不能清空列表（pick 区 385→21px、弹窗 693→329px 会闪）。
  assert.doesNotMatch(js, /pickBox\.innerHTML = '';/, '切类型不要清空列表');
  assert.match(js, /pickBox\.querySelectorAll\('\.bp-add-item\.on'\)/, '切类型只清旧选择态');
  assert.match(js, /aria-busy/, '拉取中要标记忙碌');
  assert.match(css, /#bp-add-pull \{ min-width: 72px; \}/, '刷新按钮宽度固定，避免挤动输入框');
});

test('添加会话：群列表用卡片行，不再用原生 select', () => {
  assert.doesNotMatch(js, /bp-add-pick-sel/, '旧 select 的 id 不应再出现');
  assert.match(js, /bp-add-pick-list/, '应有列表容器');
  assert.match(js, /role="listbox"/, '列表要有 listbox 语义');
  assert.match(js, /aria-multiselectable="true"/, '列表要声明可多选');
  assert.match(js, /bp-add-item/, '应有卡片行');
  assert.match(js, /qqAvatarUrl\(key, 100\)/, '应复用会话头像');
  assert.match(js, /bindArchiveAvatarFallback/, '头像失败要有首字兜底');
});

test('添加会话：点行切换选中，可多选；已添加的行不可选', () => {
  assert.match(js, /row\.dataset\.added === '1'/, '已添加行不选中');
  assert.match(js, /function togglePickRow/, '点行是切换选中');
  assert.match(js, /classList\.toggle\('on'/, '多选靠 .on 累积，不是单选');
  assert.match(js, /aria-selected/, '选中态要有可访问性标记');
  assert.doesNotMatch(js, /idIn\.value = row\.dataset\.id/, '点行不再覆盖手动输入框');
});

test('添加会话：连点不会叠出两个弹窗', () => {
  assert.match(js, /model-modal-overlay:not\(\.closing\) #bp-add-id/, '已有同款弹窗应直接返回（正在关闭的不算）');
});

test('添加会话：白名单写入走串行队列、执行时读最新配置', () => {
  assert.match(js, /var job = suAllowChain\.then\(function \(\) \{/, '应复用白名单串行队列');
  assert.match(js, /suAllowChain = job\.catch/, '队列入队后失败不阻塞后续');
});

test('添加会话：手填的号已在白名单时不计入“添加 N 个”', () => {
  assert.match(js, /!wlNow\[manual\]/, '计数要排除已在白名单的手填号');
  assert.match(js, /function allowSetNow/, '应有读取当前白名单的助手');
});

test('添加会话：一次能把选中的多个 + 手填的号一起加进去', () => {
  assert.match(js, /function selectedIds/, '要能收集多选');
  assert.match(js, /selectedIds\(\)\.forEach/, '添加时遍历多选');
  assert.match(js, /cur\.concat\(addThese\)/, '白名单一次性整体替换');
  assert.match(js, /addThese\[0\]/, '保存后定位到第一个新会话');
});

test('添加会话：切类型 / 重复拉取时旧结果不会盖新列表', () => {
  assert.match(js, /var pullSeq = 0/, '要有请求序号');
  assert.match(js, /pullSeq \+= 1/, '切类型要作废旧请求');
  assert.match(js, /seq !== pullSeq/, '旧请求返回时要丢弃结果');
});

test('添加会话：多选计数和清空按钮', () => {
  assert.match(js, /function updatePickCount/, '要有已选计数');
  assert.match(js, /function clearPickSelection/, '要能清空选择');
  assert.match(js, /bp-add-clear/, '要有清空按钮');
  assert.match(css, /\.bp-add-mark/, '未添加行要有勾选标记');
  assert.match(css, /\.bp-add-clear:disabled/, '清空按钮要有禁用态');
});

test('添加会话：列表自身滚动，已添加行有弱化样式', () => {
  assert.match(css, /\.bp-add-pick-list \{[^}]*max-height:[^}]*overflow-y: auto/, '列表要自己滚动');
  assert.match(css, /\.bp-add-item\.is-added \{ opacity:/, '已添加行要弱化');
  assert.match(css, /\.bp-add-pick-list \.bp-av \{/, '头像尺寸要对齐卡片行');
});
