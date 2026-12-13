// 2026-11-26 UI 手感优化回归：三个左栏的搜索/筛选必须真的过滤，而不是只画控件。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const APP = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const slice = (src, from, to) => {
  const a = src.indexOf(from);
  const b = src.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `切片失败：${from} → ${to}`);
  return src.slice(a, b);
};

test('存档列表：按群名/群号/最后消息搜索，且支持只看未读', () => {
  const src = read('ui/app/04-archive-usage.js');
  const state = { chats: [], chatQuery: '', chatUnreadOnly: false };
  const fn = new Function('state', 'formatChatTitle', 'chatNameOf',
    `${slice(src, 'function chatListFiltered()', 'function bindChatFilter()')}\nreturn chatListFiltered;`)(
    state, (k) => ({ 'group:1': '摸鱼群', 'group:2': '工作群' }[k] || k), (k) => ({ 'group:1': '摸鱼群', 'group:2': '工作群' }[k] || '')
  );
  state.chats = [
    { key: 'group:1', lastText: '今晚开黑', unread: 3 },
    { key: 'group:2', lastText: '周报交一下', unread: 0 }
  ];
  state.chatQuery = '摸鱼';
  assert.deepEqual(fn().map((c) => c.key), ['group:1']);
  state.chatQuery = '周报';
  assert.deepEqual(fn().map((c) => c.key), ['group:2']);
  state.chatQuery = '2';
  assert.deepEqual(fn().map((c) => c.key), ['group:2']);
  state.chatQuery = '';
  state.chatUnreadOnly = true;
  assert.deepEqual(fn().map((c) => c.key), ['group:1']);
  state.chatUnreadOnly = false;
  state.chatQuery = '不存在';
  assert.equal(fn().length, 0);
});

test('共享左栏：会话/存档/记忆的筛选接入可见列表（15-chat-chrome）', () => {
  const src = read('ui/app/15-chat-chrome.js');
  assert.ok(src.includes('data-cc-status'), '会话缺少状态筛选按钮');
  assert.ok(src.includes('data-cc-chat'), '存档缺少未读筛选按钮');
  assert.ok(src.includes('data-cc-mem'), '记忆缺少有印象/整理中筛选按钮');
  assert.ok(src.includes('g.running') && src.includes('g.waiting') && src.includes('g.error'),
    'chatGroups 必须聚合运行/等待/失败数量');
  assert.ok(src.includes('g.unread') && src.includes('g.memHas') && src.includes('g.memBusy'),
    'chatGroups 必须聚合未读/记忆状态');
  assert.ok(src.includes("st.chatFilter") && src.includes("st.memFilter"),
    '存档/记忆筛选状态必须可保持');
  // 02 的隐藏 #session-items 不再承担可见筛选，避免“输入了但列表不动”。
  const sse = read('ui/app/02-sse-sessions.js');
  assert.ok(!sse.includes('sessionFiltered()'), '02 不应再维护一套死掉的会话筛选');
  assert.ok(!read('ui/index.html').includes('id="session-q"'), '隐藏列表头里不应再放 #session-q');
});

test('记忆列表：按群名/群号搜索，并支持有印象 / 整理中筛选', () => {
  const src = read('ui/app/05-memory-settings.js');
  const state = {
    memoryFiles: [], memoryQuery: '', memoryFilterMode: 'all',
    consolidating: { 'group:3': { startedAt: 1 } }
  };
  const fn = new Function('state', 'formatChatTitle', 'chatNameOf',
    `${slice(src, 'function memoryListFiltered()', 'function bindMemoryFilter()')}\nreturn memoryListFiltered;`)(
    state, (k) => ({ 'group:1': '摸鱼群', 'group:2': '工作群' }[k] || k), (k) => ({ 'group:1': '摸鱼群', 'group:2': '工作群' }[k] || '')
  );
  state.memoryFiles = [
    { chatKey: 'group:1', impressionCount: 2, memberCount: 1 },
    { chatKey: 'group:2', impressionCount: 0, memberCount: 0 },
    { chatKey: 'group:3', impressionCount: 0, memberCount: 0 }
  ];
  state.memoryFilterMode = 'has';
  assert.deepEqual(fn().map((f) => f.chatKey), ['group:1']);
  state.memoryFilterMode = 'busy';
  assert.deepEqual(fn().map((f) => f.chatKey), ['group:3']);
  state.memoryFilterMode = 'all';
  state.memoryQuery = '工作';
  assert.deepEqual(fn().map((f) => f.chatKey), ['group:2']);
  state.memoryQuery = '不存在';
  assert.equal(fn().length, 0);
});

test('共享左栏：chatGroups 聚合会话状态、未读、记忆与存档-only 群', () => {
  const src = read('ui/app/15-chat-chrome.js');
  const state = {
    sessions: [
      { id: 's1', chatKey: 'group:1', status: 'running', startedAt: 3, trigger: '运行中触发' },
      { id: 's2', chatKey: 'group:1', status: 'error', startedAt: 2, trigger: '失败触发' },
      { id: 's3', chatKey: 'group:2', status: 'waiting', startedAt: 1, trigger: '等待触发' }
    ],
    chats: [
      { key: 'group:1', unread: 2, lastText: '存档最后一句' },
      { key: 'group:3', unread: 0, lastText: '只有存档的群' }
    ],
    memoryFiles: [
      { chatKey: 'group:1', impressionCount: 2, memberCount: 1, consolidating: true },
      { chatKey: 'group:4', impressionCount: 0, memberCount: 0 }
    ],
    consolidating: {},
    knownChats: []
  };
  const fn = new Function('state', 'S', 'kindOf', 'chatDisplayName', 'isLive',
    `${slice(src, 'function chatGroups()', 'function sessionsOf(key)')}\nreturn chatGroups;`)(
    state,
    () => state.sessions,
    (k) => String(k).startsWith('group:') ? 'g' : 'p',
    (k) => String(k),
    (s) => s && (s.status === 'running' || s.status === 'waiting')
  );
  const gs = fn();
  const by = Object.fromEntries(gs.map((g) => [g.key, g]));
  assert.equal(by['group:1'].running, 1);
  assert.equal(by['group:1'].waiting, 0);
  assert.equal(by['group:1'].error, 1);
  assert.equal(by['group:1'].unread, 2);
  assert.equal(by['group:1'].memHas, true);
  assert.equal(by['group:1'].memBusy, true);
  assert.equal(by['group:1'].archiveLast, '存档最后一句');
  assert.equal(by['group:2'].waiting, 1);
  assert.equal(by['group:3'].knownOnly, true, '只有存档的群必须补进共享左栏');
  assert.equal(by['group:4'].knownOnly, true, '只有记忆的群必须补进共享左栏');
});

test('左栏筛选控件、测试发送 Enter/草稿、全选本页、复制 JSON 都已接线', () => {
  const html = read('ui/index.html');
  for (const id of ['chat-q', 'memory-q', 'chat-unread-only']) {
    assert.ok(html.includes(`id="${id}"`), `缺少筛选控件 #${id}`);
  }
  assert.ok(html.includes('id="cc-filter"') || read('ui/app/15-chat-chrome.js').includes('id="cc-filter"'),
    '共享左栏缺少筛选条 #cc-filter');
  const archive = read('ui/app/04-archive-usage.js');
  assert.ok(archive.includes('state.chatDrafts'), '测试发送草稿必须按会话保存');
  assert.ok(archive.includes("e.key !== 'Enter' || e.isComposing"), '测试发送必须支持 Enter（忽略输入法合成）');
  assert.ok(archive.includes('chat-del-all'), '删除模式缺少全选本页');
  const sessions = read('ui/app/02-sse-sessions.js');
  assert.ok(sessions.includes('sessionRawJson'), 'JSON 复制与展示必须共用同一份口径');
  assert.ok(sessions.includes('json-copy-btn'), '缺少复制 JSON 按钮');
  const core = read('ui/app/00-core.js');
  assert.ok(core.includes('bindQuickSearch'), '缺少 Ctrl+K / 快速搜索');
  assert.ok(archive.includes('state.chatView'), '缺少按会话保存分页/滚动位置');
});

// ── 2026-11-26 终审（UI 第三份独立审查）回归 ─────────────────────────────
test('终审 P2：存档消息按真实滚动容器（全屏页里是 #session-detail）读写', () => {
  const sessions = read('ui/app/02-sse-sessions.js');
  assert.ok(sessions.includes('function archiveScrollEl()'), '缺少滚动容器判定 helper');
  // 函数行为：被 .cc-aux-pane 托管且父级是 #session-detail → 返回外层
  const fnSrc = sessions.slice(
    sessions.indexOf('function archiveScrollEl()'),
    sessions.indexOf('function initChatScrollLoader()')
  );
  const parent = { id: 'session-detail' };
  const mkDetail = (aux) => ({
    id: 'chat-detail',
    classList: { contains: (c) => aux && c === 'cc-aux-pane' },
    parentElement: parent
  });
  const run = (aux) => new Function('document', `${fnSrc}; return archiveScrollEl();`)({
    getElementById: () => mkDetail(aux)
  });
  assert.equal(run(true), parent, '全屏托管时必须用外层滚动容器');
  assert.equal(run(false).id, 'chat-detail', '独立存档页仍然自己滚');

  const archive = read('ui/app/04-archive-usage.js');
  assert.ok(archive.includes('archiveScrollEl()'), '04 的滚动保存/恢复/补偿必须走同一 helper');
  assert.ok(!/oldDetail\?\.scrollTop/.test(archive), 'selectChat 不能再固定读 #chat-detail.scrollTop');
});

test('终审 P3：快速连点会话不覆盖上一个会话的 chatView（只保存已渲染的那个）', () => {
  const archive = read('ui/app/04-archive-usage.js');
  assert.ok(archive.includes('state.chatRenderedKey === prevKey'), '保存视图前必须确认该会话已渲染');
  assert.ok(archive.includes('state.chatRenderedKey = key'), 'keepView 刷新落地也要记账');
  assert.ok(archive.lastIndexOf('state.chatRenderedKey = key') > archive.indexOf('function renderChatMessages()'),
    '全量渲染后记账');
});

test('终审 P3：没有存档/印象的行不再是死行（直接打开空详情）', () => {
  const src = read('ui/app/15-chat-chrome.js');
  assert.ok(!/showNoticeModal\('没有消息存档'/.test(src));
  assert.ok(!/showNoticeModal\('没有群友印象'/.test(src));
  assert.match(src, /window\.selectChat\(key\)/);
  assert.match(src, /loadMemoryDetail\(key\)/);
});

test('终审 P3：页头未读胶囊随标记已读 / SSE 更新，搜索清空后 × 收起', () => {
  const archive = read('ui/app/04-archive-usage.js');
  assert.ok(archive.includes('function syncChatHeaderUnread()'), '缺少页头未读同步');
  assert.match(archive, /syncChatHeaderUnread\(\);\s*\n\}/, '计数刷新路径要调用同步');
  assert.ok((archive.match(/syncChatHeaderUnread\(\)/g) || []).length >= 3, 'mark-read / mute / loadChats 都要同步');

  const src = read('ui/app/15-chat-chrome.js');
  assert.match(src, /cbtn\.dataset\.show = '0'/, '清空搜索后 × 必须收起');
});

test('终审 P3：测试发送 Enter 忽略 IME 的 keyCode 229', () => {
  const archive = read('ui/app/04-archive-usage.js');
  assert.match(archive, /e\.key !== 'Enter' \|\| e\.isComposing \|\| e\.keyCode === 229/);
});

test('终审 P3：壁纸推送串行化，在途期间丢弃的远端结果会在落地后补拉', () => {
  const wp = read('ui/app/14-wallpaper.js');
  assert.ok(wp.includes('wpPushInFlight'), '缺少推送串行化标记');
  assert.ok(wp.includes('wpPushQueued'), '连续保存应合并为最后一次');
  assert.match(wp, /if \(wpPushPending > 0\) \{ wpPullRetry = true; return; \}/, '在途时丢弃拉取必须记待补拉');
  assert.match(wp, /if \(wpPullRetry\) \{\s*\n\s*wpPullRetry = false;[\s\S]{0,120}wpPullState\(\)/, '推送落地后补拉一次');
});

// ── 2026-11-26 UI/操作手感优化 ─────────────────────────────────────────
test('大屏页标题/副标题跟随会话/存档/记忆子页切换', () => {
  const src = read('ui/app/15-chat-chrome.js');
  assert.ok(src.includes('function syncBigpageHead(mode)'), '缺少子页标题同步');
  assert.ok(src.includes('syncBigpageHead(mode);'), 'fillLeft 每次渲染都要同步标题');
  assert.ok(src.includes("sessions: ['会话选择', '左栏选聊天对象 · 右栏看每次处理']"));
  assert.ok(src.includes("chats: ['存档', '左栏选聊天对象 · 右栏看消息记录']"));
  assert.ok(src.includes("memory: ['记忆', '左栏选聊天对象 · 右栏看群友印象']"));
  assert.ok(src.includes('window.__ccSyncBigpageHead'), '14-chrome 打开大屏页后要能回填当前子页');
  const chrome = read('ui/app/14-chrome.js');
  assert.ok(chrome.includes('window.__ccSyncBigpageHead?.()'), '14 写死兜底文案后必须让 15 覆盖');
});

test('状态筛选：点「失败/运行中/等待」群时展开同状态的会话，而不是永远最新一条', () => {
  const src = read('ui/app/15-chat-chrome.js');
  assert.ok(src.includes('function sessionForFilter(list, status)'), '缺少筛选匹配 helper');
  const body = src.slice(src.indexOf('function sessionForFilter'), src.indexOf('// ── 左栏'));
  const fn = new Function(`${body}; return sessionForFilter;`)();
  const list = [
    { id: 'new-run', status: 'running' },
    { id: 'old-error', status: 'error' },
    { id: 'old-waiting', status: 'waiting' }
  ];
  assert.equal(fn(list, 'error').id, 'old-error');
  assert.equal(fn(list, 'waiting').id, 'old-waiting');
  assert.equal(fn(list, 'running').id, 'new-run');
  assert.equal(fn(list, 'all').id, 'new-run');
  assert.equal(fn([], 'error'), null);
  assert.ok(src.includes('var pick = sessionForFilter(list, st.status);'), 'pickChat 必须使用筛选匹配结果');
});

test('存档页：工具栏吸顶、可一键回到最新', () => {
  const css = read('ui/03-workspace.css');
  assert.match(css, /#chat-detail > \.chat-toolbar:not\(\.chat-del-bar\)\s*\{[^}]*position:\s*sticky/, '工具栏必须 sticky');
  const src = read('ui/app/04-archive-usage.js');
  assert.ok(src.includes('id="chat-jump-latest"'), '缺少回到最新按钮');
  assert.ok(src.includes("$('#chat-jump-latest')?.addEventListener"), '回到最新按钮没有接线');
});

test('左栏搜索：Ctrl+K 提示、Esc 清空、Enter 打开第一个结果、不再显示会变长的计数', () => {
  const src = read('ui/app/15-chat-chrome.js');
  assert.ok(src.includes('搜索群 / 好友（Ctrl+K）'), '搜索框应提示 Ctrl+K');
  assert.ok(src.includes("e.key === 'Escape'") && src.includes("e.target.id !== 'cc-q'"), '搜索框 Esc 应清空');
  assert.ok(src.includes("W_LIST.querySelector('#cc-rows-g .bp-row, #cc-rows-p .bp-row')"), 'Enter 应打开第一个结果');
  assert.equal(src.includes('cc-filter-count'), false, '筛选计数已移除：它会让会话 / 存档 / 记忆的筛选栏高度变化，列表上下跳');
});

test('文案：运行次数不再叫“会话”；卡片 token 用“总”与详情一致；缓存有解释', () => {
  const src = read('ui/app/15-chat-chrome.js');
  assert.ok(src.includes("' 次处理'"), '左栏/右栏运行次数统一叫次处理');
  assert.ok(src.includes("该聊天的 ' + sessionsOf(st.chat).length + ' 次处理"), '右栏章节标题统一');
  // 2026-11-29 Z5：卡片显示的是 totalTokens（入+出），与详情页「…总」对齐，
  //   原「输入」与详情页自相矛盾。
  assert.ok(src.includes('>总 '), '卡片 token 用“总”与详情一致');
  const usage = read('ui/app/04-archive-usage.js');
  assert.ok(usage.includes('换模型、跨群切换、同群间隔约 2 分钟都会回落'), '缓存命中要有原因解释');
});

test('全局轻提示：qaToast 存在且成功/失败不再必须弹模态框', () => {
  const dlg = read('ui/app/09-dialogs.js');
  assert.ok(dlg.includes('function qaToast(message, opts = {})'), '缺少 qaToast');
  assert.ok(dlg.includes('window.qaToast = qaToast'), 'qaToast 要挂到 window');
  const css = read('ui/05-dialogs.css');
  assert.ok(css.includes('#qa-toasts'), '缺少 toast 容器样式');
  assert.ok(css.includes('.qa-toast--ok') && css.includes('.qa-toast--err'));
});

test('消息右键菜单：复制文本 / 复制 JSON / 删除单条', () => {
  const src = read('ui/app/04-archive-usage.js');
  assert.ok(src.includes('function openChatMsgMenu(x, y, tr)'), '缺少右键菜单');
  assert.ok(src.includes("detail.addEventListener('contextmenu'"), '右键事件没有委托');
  assert.ok(src.includes('data-act="copy"') && src.includes('data-act="json"') && src.includes('data-act="delete"'));
  assert.ok(src.includes('/delete-messages'), '删除菜单应调用单条删除接口');
  assert.ok(src.includes("qaToast('已复制这条消息'") && src.includes("qaToast('已删除 1 条消息'"));
  const css = read('ui/05-dialogs.css');
  assert.ok(css.includes('.qa-msg-menu'), '缺少右键菜单样式');
});

test('存档新消息提示：滚在历史中段时显示，回顶后消失', () => {
  const src = read('ui/app/04-archive-usage.js');
  assert.ok(src.includes('id="chat-new-hint"'), '缺少新消息按钮');
  assert.ok(src.includes('function showChatNewHint(n)') && src.includes('function hideChatNewHint()'));
  assert.ok(src.includes('messages.length > prevMsgLen'), '要按新增条数判断');
  assert.ok(src.includes('sc.scrollTop > 80'), '在顶部时不应提示');
  assert.ok(src.includes("el.scrollTop < 40"), '滚回顶部要自动收起');
});

test('左栏可拖宽：分隔条、双击复位、宽度持久化', () => {
  const src = read('ui/app/15-chat-chrome.js');
  assert.ok(src.includes('function initSplitter()'), '缺少分隔条初始化');
  assert.ok(src.includes("sp.id = 'cc-splitter'"), '缺少分隔条节点');
  assert.ok(src.includes("localStorage.getItem('ccLeftWidth')"), '宽度要持久化');
  assert.ok(src.includes("localStorage.setItem('ccLeftWidth'"), '拖动结束要保存');
  assert.ok(src.includes("sp.addEventListener('dblclick'"), '双击要复位');
  const css = read('ui/06-stage.css');
  assert.ok(css.includes('.cc-splitter'), '缺少分隔条样式');
  assert.ok(css.includes('.bp-mode-chat.has-cc-splitter { gap: 0; }'), '分隔条要占掉原 gap');
  assert.ok(css.includes('body.cc-resizing'), '拖动时要锁光标/选择');
});

test('存档：底部「加载更早」按钮 + 跨天日期分隔', () => {
  const sessions = read('ui/app/02-sse-sessions.js');
  assert.ok(sessions.includes('function loadMoreChatMessages()'), '缺少共用的加载更多函数');
  assert.ok(sessions.includes('window.loadMoreChatMessages'), '按钮要能调用到加载更多');
  assert.match(sessions, /const onMore = \(\) => \{[\s\S]{0,160}loadMoreChatMessages\(\)/, '滚动加载应复用同一函数');
  const archive = read('ui/app/04-archive-usage.js');
  assert.ok(archive.includes('function chatMsgRowsHtml'), '缺少日期分隔渲染');
  assert.ok(archive.includes('chat-day-sep'), '缺少日期分隔行');
  assert.ok(archive.includes("more.textContent = `加载更早（还有 ${rest} 条）`"), '底部文案要变成可点击入口');
  assert.ok(archive.includes("moreBtn.addEventListener('click'"), '加载更早按钮没有接线');
  assert.ok(archive.includes("moreBtn.addEventListener('keydown'"), '加载更早要支持键盘');
  const css = read('ui/03-workspace.css');
  assert.ok(css.includes('tr.chat-day-sep'), '缺少日期分隔样式');
  assert.ok(css.includes('.list-more.can-load'), '缺少可点击底栏样式');
});

test('消息键盘操作：↑/↓ 换行、c 复制、Enter 菜单、Delete 删除', () => {
  const src = read('ui/app/04-archive-usage.js');
  assert.ok(src.includes('tabindex="-1"'), '消息行要可聚焦');
  assert.ok(src.includes('function bindChatMsgKeyboard(detail)'), '缺少键盘绑定');
  assert.ok(src.includes("e.key === 'ArrowDown'") && src.includes("e.key === 'ArrowUp'"));
  assert.ok(src.includes("e.key === 'c' || e.key === 'C'"), 'c 复制');
  assert.ok(src.includes("e.key === 'ContextMenu'") && src.includes("e.shiftKey && e.key === 'F10'"));
  assert.ok(src.includes("e.key === 'Delete'"), 'Delete 删除');
  assert.ok(src.includes('function deleteChatMessage(key, mid, msg)'), '删除单条应抽成共用函数');
});

test('更新报告：默认只展开最新版，旧版本收进折叠区', () => {
  const chrome = read('ui/app/14-chrome.js');
  // 2026-12-12：历史版本改懒渲染（details 带 data-lazy-history，展开时才注入节点）
  assert.ok(chrome.includes("'<details class=\"sr-history\" data-lazy-history=\"1\"><summary>历史版本（'"), '旧版本应折叠（懒渲染）');
  assert.ok(chrome.includes('latestHtml'), '最新版单独保留');
  const css = read('ui/06-stage.css');
  assert.ok(css.includes('.sr-history > summary'), '缺少历史版本折叠样式');
});
