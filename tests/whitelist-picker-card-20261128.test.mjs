// 2026-11-28：设置 → 聊天与权限里的「选择群 / 选择好友」也改成卡片行。
// 它和「添加会话」不是同一个弹窗，必须单独锁住：头像、勾选态、全选/清空、
// 隐藏 checkbox 的旧确定逻辑都不能丢。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const js = fs.readFileSync('ui/app/08-modals.js', 'utf8');
const css = fs.readFileSync('ui/03-workspace.css', 'utf8');

test('白名单选择器：卡片行 + 头像，不再是纯文字 pick-item', () => {
  assert.match(js, /bp-add-pick-list pick-card-list/, '应复用卡片列表容器');
  assert.match(js, /class="bp-row bp-add-item pick-card/, '应有卡片行');
  assert.match(js, /qqAvatarUrl\(avKey, 100\)/, '应复用会话头像');
  assert.match(js, /bindArchiveAvatarFallback/, '头像失败要有首字兜底');
  assert.doesNotMatch(js, /<label class="pick-item">/, '旧纯文字行应移除');
});

test('白名单选择器：勾选态、计数、全选/清空', () => {
  assert.match(js, /class="pick-ck"/, '真正勾选值仍用 checkbox');
  assert.match(js, /function syncPick|const syncPick/, '勾选后要同步卡片态和计数');
  assert.match(js, /#pick-count/, '标题要有已选计数');
  assert.match(js, /#pick-all/, '要有全选');
  assert.match(js, /#pick-none/, '要有清空');
  assert.match(js, /input\[type=checkbox\]:checked/, '确定逻辑仍读 checkbox');
});

test('白名单选择器：拉取成功后清掉“拉取中…”', () => {
  assert.match(js, /setResult\(''\);\s*\/\/\s*拉取成功/, '成功打开弹窗后要清状态');
});

test('白名单选择器：连点不会叠出两个弹窗', () => {
  assert.match(js, /whitelistPickerBusy/, '要有重入闸');
  assert.match(js, /document\.querySelector\('\.pick-modal'\)/, '已打开时直接返回');
});

test('白名单选择器：不在列表里的存量白名单项不能被确定抹掉', () => {
  assert.match(js, /const shownIds = new Set\(shown\.map/, '要先记下列表里出现的 id');
  assert.match(js, /const keep = \[\.\.\.selected\]\.filter\(\(id\) => !shownIds\.has\(id\)\)/, '列表外项要保留');
  assert.match(js, /target\.value = next\.join\(','\)/, '写回的是保留项 + 新勾选');
  assert.match(js, /保留 \$\{keep\.length\} 个不在列表里的/, '结果文案要说明保留了列表外项');
});

test('白名单选择器：确定后立即 flush，防抖窗口内重渲染不回滚', () => {
  assert.match(js, /dispatchEvent\(new Event\('input', \{ bubbles: true \}\)\);[\s\S]{0,400}flushSettingsSaves\(\)/,
    '派发 input 后要立即落盘');
});

test('白名单选择器：确认期间禁用确定，避免叠两层清空确认', () => {
  assert.match(js, /applyBtn\.disabled = true/, 'await 确认前禁用');
  assert.match(js, /if \(!ok\) applyBtn\.disabled = false/, '取消后恢复');
});

test('白名单选择器：弹窗语义 + 非数字 id 过滤', () => {
  assert.match(js, /role="dialog" aria-modal="true"/, '手搓遮罩要有 dialog 语义');
  assert.match(js, /const shown = list\.filter\(\(g\) => \/\^\\d\+\$\/\.test/, '过滤非数字 id');
});

test('白名单选择器：卡片和隐藏 checkbox 的样式', () => {
  assert.match(css, /\.pick-modal \{ width: 560px/);
  assert.match(css, /\.pick-card \.pick-ck \{[^}]*opacity: 0/);
  assert.match(css, /\.pick-card:focus-within \{ outline:/);
});
