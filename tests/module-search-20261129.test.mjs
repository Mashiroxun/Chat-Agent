// 2026-11-29：技能 / 插件页加搜索框。
// 插件一多，状态 + 来源两排筛选仍然找不到；搜索要覆盖名称、id、说明、目录、
// 工具 id 和加载错误，并且和两排筛选同时生效（计数 = 卡片数）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const js = fs.readFileSync('ui/app/06-settings-render.js', 'utf8');
const css = fs.readFileSync('ui/04-usage.css', 'utf8');

test('搜索状态与匹配谓词：名称/id/说明/目录/工具 id/加载错误', () => {
  assert.match(js, /const MODULE_QUERY = \{ skill: '', plugin: '' \}/);
  assert.match(js, /const rawQuery = String\(MODULE_QUERY\[kind\] \|\| ''\)/);
  assert.match(js, /const qTokens = rawQuery\.toLowerCase\(\)\.split\(\/\\s\+\/\)/);
  assert.match(js, /s\.id, s\.name, s\.description, s\.dir, s\.version, s\.category/);
  assert.match(js, /s\.builtin \? '内置' : '第三方', s\.loadError, s\.reason/);
  assert.match(js, /toolTextById\.get\(String\(s\.id/);
  assert.match(js, /\.\.\.\(Array\.isArray\(s\.toolIds\) \? s\.toolIds : \[\]\)/);
});

test('多关键词：显示原始输入（保留尾随空格），匹配用 trim 后的 token', () => {
  // 旧实现把 trim 后的值回填输入框：输入「表情 」暂停 180ms 空格就没了，
  // 接着打「禁用」会变成「表情禁用」，多关键词搜索直接失效。
  assert.match(js, /value="\$\{esc\(rawQuery\)\}"/);
  assert.equal(js.includes('value="${esc(query)}"'), false, '输入框不能回填 trim 后的值');
});

test('工具名搜索：/api/tools 带 skillId，旧载荷可按 id 前缀兜底', () => {
  const route = fs.readFileSync('src/routes/skills.js', 'utf8');
  assert.match(route, /skillId: t\.skillId \?\? null/, '接口必须返回工具所属模块');
  assert.match(js, /t\?\.skillId \|\| String\(t\?\.id \|\| ''\)\.split\('__'\)\[0\]/, '旧载荷要能退回 id 前缀');
});

test('直接进入技能/插件页时补拉工具元数据，不依赖先打开设置页', () => {
  assert.match(js, /const needTools = rescan \|\| !\(Array\.isArray\(state\.toolRegistry\)/);
  assert.match(js, /api\('\/api\/tools'\)/);
  assert.match(js, /if \(toolsP\) await toolsP;/);
});

test('后台数据刷新不能在用户打字时重画搜索框（丢焦点/打断输入）', () => {
  assert.match(js, /moduleStateFingerprint\(\) === before\) return;\s+\/\/ 数据没变/);
  assert.match(js, /classList\.contains\('mod-search-input'\)\) return;/);
});

test('搜索与状态/来源筛选同时生效，计数和 shown 同源', () => {
  assert.match(js, /const byQuery = items\.filter\(matchQuery\)/);
  assert.match(js, /const bySrc = byQuery\.filter\(\(s\) => matchSrc\(s, srcFilter\)\)/);
  assert.match(js, /const byState = byQuery\.filter\(\(s\) => matchState\(s, filter\)\)/);
  assert.match(js, /orderedFinal\.filter\(\(s\) => matchQuery\(s\) && matchSrc\(s, srcFilter\) && matchState\(s, filter\)\)/);
});

test('搜索框：占位、清空、匹配计数、无结果文案', () => {
  assert.match(js, /class="mod-search-input"/);
  assert.match(js, /placeholder="搜索\$\{kind === 'skill' \? '技能' : '插件'\}/);
  assert.match(js, /data-mod-search-clear="\$\{esc\(kind\)\}"/);
  assert.match(js, /匹配 \$\{byQuery\.length\} \/ \$\{items\.length\}/);
  assert.match(js, /没有匹配的条目，换个关键词试试/);
});

test('输入防抖 + 重渲染后焦点/光标回到搜索框，Esc 清空', () => {
  assert.match(js, /setTimeout\(commitSearch, 180\)/);
  assert.match(js, /next\.focus\(\{ preventScroll: true \}\)/);
  assert.match(js, /next\.setSelectionRange\(caret, caret\)/);
  assert.match(js, /e\.key !== 'Escape'/);
});

test('中文输入法：composition 期间不重画输入框，结束后再去抖提交', () => {
  assert.match(js, /searchEl\.addEventListener\('compositionstart'/);
  assert.match(js, /searchEl\.addEventListener\('compositionend'/);
  assert.match(js, /if \(composing \|\| e\.isComposing\) return;/);
  assert.match(js, /if \(composing\) return;\s+\/\/ Esc/);
});

test('输入后立刻点筛选：先落盘在途输入，只重画一次、不抢焦点', () => {
  assert.match(js, /const flushSearchInput = \(\) =>/);
  assert.match(js, /flushSearchInput\(\);\s*\n\s*MODULE_FILTER\[kind\]/);
  assert.match(js, /flushSearchInput\(\);\s*\n\s*MODULE_SOURCE\[kind\]/);
});

test('搜索框放在状态筛选同一行的右侧，不额外占一整行', () => {
  assert.match(js, /class="mod-search mod-search-inline"/);
  assert.match(js, /\+ searchHtml\s*\+ '<\/div>'/);
  assert.match(css, /\.mod-search-inline \{[^}]*margin: 0 0 0 auto/);
  assert.match(css, /\.mod-search-box \{/);
});

test('搜索框样式：放大镜、对比度、聚焦高亮', () => {
  assert.match(css, /\.mod-search-ico \{/);
  assert.match(css, /\.mod-search-input \{[^}]*background: var\(--layer-2\)/);
  assert.match(css, /\.mod-search-input:focus \{[^}]*box-shadow: 0 0 0 3px/);
  assert.match(css, /\.mod-search-box:focus-within \.mod-search-ico/);
  assert.match(css, /\.mod-search-input::placeholder \{/);
});

test('筛选条：状态 / 来源分组标签 + 胶囊 + 滑动指示条', () => {
  assert.match(js, /class="mod-flt-label">状态/);
  assert.match(js, /class="mod-flt-label">来源/);
  assert.match(js, /class="mod-flt mod-flt--src/);
  assert.match(js, /aria-pressed="\$\{f\.id === filter \? 'true' : 'false'\}"/);
  assert.match(js, /class="mod-flt-ind"/);
  assert.match(css, /\.mod-flt \{/);
  assert.match(css, /\.mod-flt-ind \{[\s\S]{0,150}background: var\(--accent\)/);
  assert.match(css, /\.mod-filters--src \.mod-flt-ind \{[\s\S]{0,180}background: color-mix\(in srgb, var\(--accent\) 13%, transparent\)/);
  assert.match(js, /function captureModFilterIndicator/);
  assert.match(js, /function syncModFilterIndicators/);
  assert.match(js, /ind\.animate\(\[/);
  assert.match(js, /syncModFilterIndicators\(scope, from\)/);
  assert.equal(/modChipOn/.test(css), false, '不要再回到只换背景色的淡入');
});

test('首页更新报告已补上本轮用户可感知改动', () => {
  const home = fs.readFileSync('ui/app/14-chrome.js', 'utf8');
  for (const marker of [
    '技能 / 插件页搜索框',
    '默认全部展开',
    '系统时间往回跳',
    '壁纸页点「刷新」',
    '左侧快捷开关还停在旧状态',
    '开发工单页遇到一次超慢请求',
    '连续两次用同一个账号',
    '截断位置是 emoji',
    '聊天存档被写成一片空白',
    '图片缓存索引损坏',
    '记忆整理遇到限流',
    '插件自带面板不再继承控制台权限'
  ]) {
    assert.ok(home.includes(marker), `首页更新报告缺少：${marker}`);
  }
});

test('首页更新报告：安全条目归到「修复」组，不落到「优化」', () => {
  const home = fs.readFileSync('ui/app/14-chrome.js', 'utf8');
  assert.match(home, /if \(\/\^\(修掉\|修复\|安全\)\/\.test\(text\)\) return 'fix';/);
});

