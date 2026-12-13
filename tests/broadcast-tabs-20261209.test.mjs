// 2026-12-09 晚：群发弹窗和「添加会话」统一 —— 群聊 / 私聊用两个按钮切换，
// 不再把两类目标混在一张长列表里；两份列表都留在 DOM 里，切 tab 即时显示，
// 勾选跨类型保留，确认 / 发送仍按全部已勾选目标走。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const js = fs.readFileSync('ui/app/10-feedback.js', 'utf8');
const dialogsCss = fs.readFileSync('ui/05-dialogs.css', 'utf8');
const workspaceCss = fs.readFileSync('ui/03-workspace.css', 'utf8');

test('群发弹窗：群聊 / 私聊用两个按钮切换，不再混排', () => {
  assert.match(js, /id="bc-kind" role="group"/, '类型要有分组语义');
  assert.match(js, /data-bc-kind="group"/, '群聊按钮');
  assert.match(js, /data-bc-kind="private"/, '私聊按钮');
  assert.match(js, /class="bc-pane" data-pane="group"/, '群聊列表单独一层');
  assert.match(js, /class="bc-pane" data-pane="private"/, '私聊列表单独一层');
  assert.match(js, /const setBcKind =/, '切 tab 要同步选中态与可见列表');
  assert.match(js, /p\.hidden = p\.dataset\.pane !== next/, '只显示当前类型');
  assert.match(js, /const activeBoxes =/, '全选要按当前 tab 取');
  assert.match(js, /const syncPicked =/, '勾选要更新已选计数');
  assert.match(js, /bcScroll/, '两个 tab 要各自记住滚动位置');
  assert.match(js, /bcTargets\.scrollTop = bcScroll\[next\]/, '切 tab 要恢复对应滚动位置');
  assert.doesNotMatch(js, /bc-all-groups|bc-all-friends/, '旧的混排全选按钮应移除');
  assert.match(js, /let broadcastOpening = false/, '拉列表期间要防连点');
  assert.match(js, /broadcastOpening \|\| document\.querySelector\('#bc-targets'\)/, '已打开时直接返回');
  assert.match(js, /timeoutMs: 10000/, '拉取列表要有超时，避免按钮被永久锁死');
  assert.match(js, /const pageAlive =/, '关页后迟到的列表结果不能再弹出群发框');
  assert.match(dialogsCss, /\.seg--full\s*\{[^}]*width:\s*100%/, '复用分段控件样式');
  assert.match(workspaceCss, /#bc-targets \{[^}]*height: min\(38vh, 420px\)/, '目标列表固定高度，切 tab 不改变弹窗高度');
  // 2026-12-09 晚：目标行改成卡片（头像 + 名称 + 号），不再是纯文字 pick-item。
  assert.match(js, /bp-row bp-add-item pick-card/, '目标行要复用添加会话的卡片样式');
  assert.match(js, /class="pick-ck"/, '卡片行里保留隐藏 checkbox 作为真实值');
  assert.match(js, /qqAvatarUrl\(key, 100\)/, '卡片行要有头像');
  assert.match(js, /bindArchiveAvatarFallback/, '头像失败要有首字兜底');
  assert.match(js, /const rowName =/, '确认阶段的目标名要从卡片标题取');
});

test('群发弹窗：确认阶段隐藏类型切换，返回后恢复', () => {
  const enter = js.slice(js.indexOf('const enterConfirm ='), js.indexOf('const exitConfirm ='));
  const exitStart = js.indexOf('const exitConfirm =');
  const exit = js.slice(exitStart, js.indexOf("backBtn.addEventListener('click', exitConfirm)", exitStart));
  assert.match(enter, /#bc-kind.*classList\.add\('hidden'\)/s, '确认阶段要隐藏类型切换');
  assert.match(exit, /#bc-kind.*classList\.remove\('hidden'\)/s, '返回修改后要恢复类型切换');
  assert.match(js, /activeBoxes\(\)\.forEach/, '全选本类只勾当前列表');
  assert.match(js, /boxes\(\)\.forEach\(\(b\) => \{ b\.checked = false; \}\)/, '全不选清空两类');
});
