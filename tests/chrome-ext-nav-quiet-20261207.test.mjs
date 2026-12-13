// 左栏「组内切子项只挪高亮」修复回归网（2026-12-07）。
// 问题：切子项时左栏结构未变，却每次整块 innerHTML 重建 + qaSideCascade 重播弹入 →
//       整栏闪一下、hover 态丢失、焦点重建、白烧 DOM。
// 覆盖：sessions（会话/存档/记忆）、ops（连接/自检/桌宠）、ext（扩展六项）。
// 边界：跨组/首次/结构变化仍重建；单元素组（壁纸/设置）不短路；usage 走 data-usage-dim。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const SRC = read('ui/app/14-chrome.js');

const SHORT = SRC.slice(
  SRC.indexOf('function updateNavHighlightOnly(name, group) {'),
  SRC.indexOf('\n  }', SRC.indexOf('function updateNavHighlightOnly(name, group) {'))
);

test('存在泛化的同组短路函数，不再限定 ext', () => {
  assert.match(SRC, /function updateNavHighlightOnly\(name, group\) \{/);
  assert.ok(!/group\.key !== 'ext'/.test(SHORT), '不能再只放行 ext 一组');
  assert.match(SRC, /if \(updateNavHighlightOnly\(name, group\)\) \{/);
});

test('单元素组不短路，避免挡住壁纸 / 设置各自的入场逻辑', () => {
  assert.match(SHORT, /if \(want\.length < 2\) return false;/);
});

test('短路前逐项比对 DOM 与 navSubs||subs 顺序，结构不一致则不短路', () => {
  assert.match(SHORT, /var want = group\.navSubs \|\| group\.subs \|\| \[\];/,
    '目标序列须与渲染同源');
  assert.match(SHORT, /if \(els\.length !== want\.length\) return false;/,
    '数量不等必须放弃短路');
  assert.match(SHORT, /for \(var i = 0; i < want\.length; i\+\+\) \{\s*if \(els\[i\]\.getAttribute\('data-sub'\) !== want\[i\]\) return false;\s*\}/,
    '必须逐项比对顺序，跨组切回时结构不同才能走回原重建');
});

test('短路只挪 .on / aria-current，不碰 innerHTML', () => {
  assert.ok(!SHORT.includes('innerHTML'), '短路函数内禁止出现 innerHTML 重建');
  assert.match(SHORT, /el\.classList\.toggle\('on', on\)/, '必须切换 .on');
  assert.match(SHORT, /el\.setAttribute\('aria-current', 'page'\)/, '高亮项要有 aria-current');
  assert.match(SHORT, /el\.removeAttribute\('aria-current'\)/, '非高亮项要移除 aria-current');
});

test('renderSideNav 在重建前短路，命中则提前 return 跳过重建与弹入', () => {
  const fn = SRC.slice(
    SRC.indexOf('function renderSideNav(name, group)'),
    SRC.indexOf('\n  }', SRC.indexOf('function renderSideNav(name, group)'))
  );
  const call = fn.indexOf('updateNavHighlightOnly(name, group)');
  const rebuild = fn.indexOf('renderSideNavInner(name, group)');
  const cascade = fn.indexOf('qaSideCascade');
  assert.ok(call >= 0 && call < rebuild && rebuild < cascade,
    '顺序必须是：短路 → 重建 → 弹入');
  assert.match(fn, /if \(updateNavHighlightOnly\(name, group\)\) \{[\s\S]*?return;/,
    '短路命中必须提前 return，否则仍会重建');
});

test('三组左栏条目序列固定，组内切换文字/图标/顺序不变', () => {
  assert.match(SRC, /\{ key: 'sessions', label: '会话', home: 'sessions', subs: \['sessions', 'chats', 'memory'\] \}/);
  assert.match(SRC, /key: 'ops',\s*label: '工具', home: 'connection', subs: \['connection', 'harness', 'desktop-pet'\] \}/);
  assert.match(SRC, /navSubs: \['skillmarket', 'pluginmarket', 'personamarket', 'skills', 'plugins', 'personas'\]/);
  // 渲染同源：sessions 用 GROUPS[0].subs，ops/ext 用 navSubs||subs
  assert.match(SRC, /GROUPS\[0\]\.subs\.map\(function \(s\) \{ return navItemHtml\(s, s === name\); \}\)/);
  assert.match(SRC, /var navSubs = group\.navSubs \|\| group\.subs;\s*\n\s*sideNav\.innerHTML = navSubs\.map/);
  assert.match(SRC, /extSeg\('市场', \['skillmarket', 'pluginmarket', 'personamarket'\]\)/);
  assert.match(SRC, /extSeg\('已安装', \['skills', 'plugins', 'personas'\]\)/);
});

test('usage 左栏用 data-usage-dim 就地更新，不与 data-sub 短路串台', () => {
  assert.match(SRC, /\$\$\('#side-nav \[data-usage-dim\]'\)\.forEach/);
  assert.match(SRC, /function applyUsageDim\(stats\)/);
  const inner = SRC.slice(
    SRC.indexOf('function renderSideNavInner(name, group)'),
    SRC.indexOf('\n  }', SRC.indexOf('function renderSideNavInner(name, group)'))
  );
  assert.match(inner, /data-usage-dim=/);
});

test('行为：三组切子项只挪高亮、不碰 innerHTML；跨组结构不同仍走回重建', () => {
  const start = SRC.indexOf('function updateNavHighlightOnly(name, group) {');
  const fnSrc = SRC.slice(start, SRC.indexOf('\n  }', start) + 4);
  const make = (sideNav) => new Function('sideNav', fnSrc + '\nreturn updateNavHighlightOnly;')(sideNav);

  function fakeNav(subs) {
    // 元素必须缓存：短路函数内部与外部断言要拿到同一份对象，否则 .on 改在副本上。
    const els = subs.map((s) => {
      const classes = new Set(['sn-item']);
      const attrs = { 'data-sub': s };
      return {
        getAttribute: (k) => (k in attrs ? attrs[k] : null),
        setAttribute: (k, v) => { attrs[k] = v; },
        removeAttribute: (k) => { delete attrs[k]; },
        classList: {
          toggle: (c, on) => { on ? classes.add(c) : classes.delete(c); },
          contains: (c) => classes.has(c)
        },
        _classes: classes
      };
    });
    return {
      innerHTML: '',
      querySelectorAll(sel) { return sel === '.sn-item[data-sub]' ? els : []; }
    };
  }

  const sessions = { key: 'sessions', subs: ['sessions', 'chats', 'memory'] };
  const ops = { key: 'ops', subs: ['connection', 'harness', 'desktop-pet'] };
  const ext = { key: 'ext', navSubs: ['skillmarket', 'pluginmarket', 'personamarket', 'skills', 'plugins', 'personas'] };

  for (const [group, target] of [[sessions, 'chats'], [ops, 'harness'], [ext, 'plugins']]) {
    const nav = fakeNav(group.navSubs || group.subs);
    const fn = make(nav);
    assert.equal(fn(target, group), true, `${group.key} 切子项应命中短路`);
    const els = nav.querySelectorAll('.sn-item[data-sub]');
    const on = els.filter((e) => e._classes.has('on'));
    assert.equal(on.length, 1, `${group.key} 必须恰好一项高亮`);
    assert.equal(on[0].getAttribute('data-sub'), target, `${group.key} 高亮项应是目标`);
    assert.equal(nav.innerHTML, '', `${group.key} 短路不得触碰 innerHTML`);
  }

  // 跨组：DOM 还是 sessions 三项，目标却是 ext 六项 → 结构不匹配，走回原重建。
  const crossNav = fakeNav(sessions.subs);
  assert.equal(make(crossNav)('skills', ext), false, '跨组结构不同必须放弃短路');
  // 单元素组（壁纸 / 设置）不短路。
  assert.equal(make(fakeNav(['settings']))('settings', { key: 'settings', subs: ['settings'] }), false);
});
