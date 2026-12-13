// 2026-12-11：会话选择页右栏「有 N 次处理、下面整块空白」回归网。
//
// 真实 bug 根因（已修）：
//   animateCcCards() 用 `for (var el = cards[i])`，所有 finish 回调共享同一个
//   函数级 `el`，一批卡片只有最后一张被清掉内联 opacity:0；展开在首屏的选中卡
//   一直透明 → 只看得见「该聊天的 N 次处理」标题，下面一片空白。
// 另一条同类路径：applyRightInner() 的 cards.appendChild(buildCard(...)) 没有
//   逐卡 try/catch，一张卡抛错就中断整轮，而 DETAIL 已清空、ensureHead 已挂上
//   标题 → 同样是有数量、零卡。
//
// 这里既有「源码契约」也有可执行的最小 DOM stub 测试：动画的 finish / cancel /
// 超时 / visibilitychange 四条清理路径都必须在每张卡上真的清掉内联样式。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const CHROME = read('ui/app/15-chat-chrome.js');
const CSS = read('ui/06-stage.css');

const slice = (src, from, to) => {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `找不到起点：${from}`);
  const b = src.indexOf(to, a);
  assert.ok(b > a, `找不到终点：${to}`);
  return src.slice(a, b);
};

function makeCard(top, height = 36) {
  return {
    __qaEntered: false,
    style: {},
    getBoundingClientRect: () => ({ top, bottom: top + height, width: 300, height })
  };
}

function makeAnim() {
  const listeners = Object.create(null);
  return {
    __qaKeep: false,
    canceled: false,
    addEventListener(type, fn) {
      (listeners[type] || (listeners[type] = [])).push(fn);
    },
    fire(type) {
      (listeners[type] || []).slice().forEach((fn) => fn());
    },
    cancel() {
      this.canceled = true;
      this.fire('cancel');
    }
  };
}

function harness(animateOverride) {
  const documentStub = {
    visibilityState: 'visible',
    listeners: Object.create(null),
    addEventListener(type, fn) {
      (this.listeners[type] || (this.listeners[type] = [])).push(fn);
    },
    removeEventListener(type, fn) {
      const list = this.listeners[type] || [];
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    dispatch(type) {
      (this.listeners[type] || []).slice().forEach((fn) => fn());
    }
  };
  const windowStub = {
    matchMedia: () => ({ matches: false }),
    innerHeight: 800
  };
  const timers = [];
  const setTimeoutStub = (fn, ms) => {
    timers.push({ fn, ms, cleared: false });
    return timers.length;
  };
  const clearTimeoutStub = (id) => {
    const t = timers[id - 1];
    if (t) t.cleared = true;
  };
  const byEl = new Map();
  const qaAnimateOnce = animateOverride || ((el, frames, options, key) => {
    const anim = makeAnim();
    if (!byEl.has(el)) byEl.set(el, {});
    byEl.get(el)[key] = anim;
    return anim;
  });
  const src = slice(CHROME, 'function animateCcCards(root)', 'function gotoPage(name)');
  const animate = new Function(
    'window', 'document', 'qaAnimateOnce', 'setTimeout', 'clearTimeout',
    `${src}\nreturn animateCcCards;`
  )(windowStub, documentStub, qaAnimateOnce, setTimeoutStub, clearTimeoutStub);
  return { animate, documentStub, windowStub, timers, byEl };
}

test('源码契约：逐卡闭包绑定，finish/cancel/超时/隐藏四条路都清理', () => {
  const anim = slice(CHROME, 'function animateCcCards(root)', 'function gotoPage(name)');
  assert.ok(anim.includes('function startOne(el, delay)'),
    '每张卡要用独立函数作用域绑定 el，不能再共享 for(var el) 的闭包');
  assert.ok(!anim.includes('var el = cards[i];'), '旧共享闭包写法必须消失');
  assert.ok(anim.includes("slide.addEventListener('finish'"), '正常结束要清内联');
  assert.ok(anim.includes("slide.addEventListener('cancel'"), '动画取消要清内联');
  assert.ok(anim.includes('visibilitychange'), '页面隐藏时要兜底清理');
  assert.ok(anim.includes('setTimeout(hardDone, delay + 650)'), 'finish 不来时要有超时兜底');
  assert.ok(anim.includes('slide.cancel()') && anim.includes('fade.cancel()'),
    '超时/取消/隐藏时先取消动画；fill:backwards 会继续压住 opacity，只清内联不够');
  assert.ok(anim.includes('if (!rect || (!rect.width && !rect.height)) continue;'),
    'display:none / 未布局的卡不能当视口内卡压成透明');
  assert.ok(anim.includes('card.__qaEntered'), '同一节点只入场一次');
});

test('多张卡各自 finish 后都被清理（旧实现只有最后一张会清）', () => {
  const { animate, byEl, documentStub, timers } = harness();
  const cards = [makeCard(0), makeCard(40), makeCard(80), makeCard(1400)];
  const root = { querySelectorAll: () => cards, getClientRects: () => [1] };
  const animated = animate(root);
  assert.equal(animated, 3, '只动画视口内的前 3 张，第 4 张在视口外');
  assert.deepEqual(cards.slice(0, 3).map((c) => c.style.opacity), ['0', '0', '0']);
  assert.equal(cards[3].style.opacity, undefined, '视口外卡片不能被压成透明');
  assert.ok(cards.slice(0, 3).every((c) => c.__qaEntered === true));
  assert.ok(cards[3].__qaEntered === false);

  // 每张卡都只触发一次 finish（淡入先结束）；旧闭包会全部清到最后一张，
  // 前两张永久留 opacity:0 —— 本断言正是 UI 空白的根因回归。
  cards.slice(0, 3).forEach((card) => byEl.get(card).__qaFade.fire('finish'));
  assert.deepEqual(cards.slice(0, 3).map((c) => c.style.opacity), ['', '', '']);
  assert.deepEqual(cards.slice(0, 3).map((c) => c.style.transform), ['', '', '']);
  assert.ok(timers.every((t) => t.cleared), '正常 finish 后兜底定时器要撤掉');
  assert.equal((documentStub.listeners.visibilitychange || []).length, 0,
    '全部卡收口后要摘掉 visibilitychange 监听');
});

test('动画 cancel 时立即取消另一段并清内联（不会永久透明）', () => {
  const { animate, byEl } = harness();
  const cards = [makeCard(0), makeCard(40)];
  const root = { querySelectorAll: () => cards, getClientRects: () => [1] };
  animate(root);
  const first = byEl.get(cards[0]);
  first.__qaSlide.cancel();
  assert.equal(cards[0].style.opacity, '', '取消后第一张卡 opacity 必须清掉');
  assert.equal(cards[0].style.transform, '');
  assert.equal(first.__qaSlide.canceled, true);
  assert.equal(first.__qaFade.canceled, true, '取消一段要连带取消另一段');

  const second = byEl.get(cards[1]);
  second.__qaFade.cancel();
  assert.equal(cards[1].style.opacity, '', '第二张卡也必须各自清掉');
  assert.equal(cards[1].style.transform, '');
});

test('finish 不触发时，超时兜底会 cancel 动画并清内联', () => {
  const { animate, cards, timers, byEl } = (() => {
    const h = harness();
    const card = makeCard(0);
    h.animate({ querySelectorAll: () => [card], getClientRects: () => [1] });
    return { ...h, cards: [card] };
  })();
  assert.equal(cards[0].style.opacity, '0');
  assert.equal(timers.length, 1, '应当挂一个超时兜底');
  assert.equal(timers[0].ms, 650);
  timers[0].fn();
  assert.equal(cards[0].style.opacity, '');
  assert.equal(cards[0].style.transform, '');
  assert.equal(byEl.get(cards[0]).__qaSlide.canceled, true);
  assert.equal(byEl.get(cards[0]).__qaFade.canceled, true);
});

test('WAAPI 抛异常或返回 null 时立即清内联，不留初始透明态', () => {
  {
    const h = harness(() => { throw new Error('no waapi'); });
    const card = makeCard(0);
    h.animate({ querySelectorAll: () => [card], getClientRects: () => [1] });
    assert.equal(card.style.opacity, '', '动画构造抛错时必须立刻硬切');
    assert.equal(card.style.transform, '');
    assert.equal(h.timers.length, 0, '已经收口就不该再挂超时');
  }
  {
    const h = harness(() => null);
    const card = makeCard(0);
    h.animate({ querySelectorAll: () => [card], getClientRects: () => [1] });
    assert.equal(card.style.opacity, '', 'WAAPI 不可用时元素必须保持静态可见');
    assert.equal(card.style.transform, '');
    assert.equal(h.timers.length, 0);
  }
});

test('页面隐藏 / 根节点不可见 / reduced-motion / 0 尺寸卡都不写透明起始态', () => {
  {
    const h = harness();
    h.documentStub.visibilityState = 'hidden';
    const card = makeCard(0);
    assert.equal(h.animate({ querySelectorAll: () => [card], getClientRects: () => [1] }), 0);
    assert.equal(card.style.opacity, undefined);
  }
  {
    const h = harness();
    const card = makeCard(0);
    assert.equal(h.animate({ querySelectorAll: () => [card], getClientRects: () => [] }), 0);
    assert.equal(card.style.opacity, undefined);
  }
  {
    const h = harness();
    h.windowStub.matchMedia = () => ({ matches: true });
    const card = makeCard(0);
    assert.equal(h.animate({ querySelectorAll: () => [card], getClientRects: () => [1] }), 0);
    assert.equal(card.style.opacity, undefined);
  }
  {
    const h = harness();
    const zero = makeCard(0, 0);
    zero.getBoundingClientRect = () => ({ top: 0, bottom: 0, width: 0, height: 0 });
    assert.equal(h.animate({ querySelectorAll: () => [zero], getClientRects: () => [1] }), 0);
    assert.equal(zero.style.opacity, undefined);
  }
});

test('动画途中页面隐藏：visibilitychange 立即硬清理', () => {
  const { animate, documentStub, byEl } = harness();
  const card = makeCard(0);
  animate({ querySelectorAll: () => [card], getClientRects: () => [1] });
  assert.equal(card.style.opacity, '0');
  documentStub.visibilityState = 'hidden';
  documentStub.dispatch('visibilitychange');
  assert.equal(card.style.opacity, '');
  assert.equal(card.style.transform, '');
  assert.equal(byEl.get(card).__qaSlide.canceled, true);
  assert.equal((documentStub.listeners.visibilitychange || []).length, 0,
    '硬清理后要摘掉隐藏监听，避免泄漏');
});

test('单卡构建异常只回退这一张，后面的卡继续建（可执行）', () => {
  const src = slice(CHROME, 'function buildCardSafe(s, selId, nodes)', 'function buildCard(s, selId, nodes)');
  const appendCardSafe = new Function(
    'buildCard', 'buildFallbackCard', 'console',
    `${src}\nreturn appendCardSafe;`
  )(
    (s) => {
      if (s.bad) throw new Error('boom');
      return { kind: 'ok', sid: s.id };
    },
    (s) => ({ kind: 'fallback', sid: s.id }),
    { error() {}, warn() {} }
  );
  const container = { children: [], appendChild(n) { this.children.push(n); } };
  const results = [
    { id: 'a', bad: true },
    { id: 'b', bad: false },
    { id: 'c', bad: true }
  ].map((s) => appendCardSafe(container, s, null, null));

  assert.deepEqual(results, [true, true, true], '一张坏卡不能中断整批');
  assert.deepEqual(container.children.map((n) => n.kind), ['fallback', 'ok', 'fallback']);
});

test('兜底卡也失败时返回 false，但下一张仍能继续', () => {
  const src = slice(CHROME, 'function buildCardSafe(s, selId, nodes)', 'function buildCard(s, selId, nodes)');
  let fallbackBroken = true;
  const appendCardSafe = new Function(
    'buildCard', 'buildFallbackCard', 'console',
    `${src}\nreturn appendCardSafe;`
  )(
    (s) => {
      if (s.bad) throw new Error('boom');
      return { kind: 'ok', sid: s.id };
    },
    (s) => {
      if (fallbackBroken) throw new Error('fallback boom');
      return { kind: 'fallback', sid: s.id };
    },
    { error() {}, warn() {} }
  );
  const container = { children: [], appendChild(n) { this.children.push(n); } };
  const bad = appendCardSafe(container, { id: 'a', bad: true }, null, null);
  fallbackBroken = false;
  const good = appendCardSafe(container, { id: 'b', bad: false }, null, null);
  const fallback = appendCardSafe(container, { id: 'c', bad: true }, null, null);

  assert.equal(bad, false, '正常构建和兜底都失败时如实返回 false');
  assert.equal(good, true);
  assert.equal(fallback, true);
  assert.deepEqual(container.children.map((n) => n.kind), ['ok', 'fallback']);
});

test('applyRightInner 首屏至少 1 张、逐卡兜底，并保留 cc-cards 容器', () => {
  const apply = slice(CHROME, 'function applyRightInner()', 'function applyRightAux(');
  assert.ok(apply.includes('ccShown = Math.max(1, CC_CARD_PAGE)'),
    '首屏分页窗口至少 1 张');
  assert.ok(apply.includes('var firstCount = list.length ? Math.min(ccShown, list.length) : 0;'));
  assert.ok(apply.includes('appendCardSafe(cards, s, selId, nodes)'),
    '首屏必须走逐卡兜底');
  assert.ok(apply.indexOf('appendCardSafe') < apply.indexOf('DETAIL.appendChild(cards)'),
    '卡片要先建成/兜底后才挂 #cc-cards');
  assert.ok(apply.includes('if (list.length && !renderedCards)'),
    '全部失败时要显式提示，不能只剩标题');
  assert.ok(apply.includes('cc-cards-failed'));
  assert.ok(apply.includes("cards.id = 'cc-cards'"));
  assert.ok(apply.includes('DETAIL.appendChild(cards)'),
    '即使构建异常，容器也必须 append 到 DETAIL');

  const loadMore = slice(CHROME, 'function loadMoreCards()', 'function restoreExpanded(');
  assert.ok(loadMore.includes('appendCardSafe(frag, s, null, null)'),
    '滚底补卡也必须逐卡兜底');

  const refresh = slice(CHROME, 'function refreshCards()', '// ── r37');
  assert.ok(refresh.includes('buildCardSafe(s, null, null)'),
    '轮询补卡也必须逐卡兜底');
  assert.ok(refresh.includes('card.__qaHeadErr'),
    '轮询更新卡头失败只跳过这一张，不能中断整轮');
  assert.ok(refresh.includes('if (!el) return;'),
    '补卡失败时跳过排序，不能把 null 塞进 DOM');
});

test('CSS 给异常卡/整栏失败提示留了可见样式', () => {
  assert.ok(CSS.includes('.bp-card.cc-card-error'), '单卡异常要有可见样式');
  assert.ok(CSS.includes('.cc-cards-failed'), '整栏失败提示要有可见样式');
});
