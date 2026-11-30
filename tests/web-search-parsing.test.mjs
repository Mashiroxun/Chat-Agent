// 2026-11-27：联网搜索的纯解析函数离线 fixture。
//
// 这些函数依赖搜索引擎页面结构，改版就会坏；用固定 HTML/JSON 锁住当前行为，
// 以后改解析规则能立刻看到影响面。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  sanitizeQuery, simplifyQuery, queryKeywords,
  parseBingResults, parseBingImageUrls, parseSoImageUrls,
  buildSiteSearchUrl, extractImageUrls, extractPageDigest
} from '../src/web-search.js';

test('查询词清洗：去 CQ 码/控制字符、压空白、截 120', () => {
  assert.equal(sanitizeQuery('[CQ:at,qq=123]  今日   AI 新闻 '), '今日 AI 新闻');
  assert.equal(sanitizeQuery('a\u0000b\nc'), 'a b c');
  assert.equal(sanitizeQuery('x'.repeat(200)).length, 120);
  assert.equal(sanitizeQuery(null), '');
  // 120 切点落在 emoji 的代理对中间时，不能留下半个代理对（发出去是乱码）
  const cut = sanitizeQuery('a'.repeat(119) + '😀');
  assert.equal(cut.length, 119);
  assert.equal(/[\uD800-\uDFFF]/.test(cut), false, '不能留下孤立代理项');
});

test('简化查询：去掉搜索口语与时间词', () => {
  assert.equal(simplifyQuery('帮我搜一下 今日 AI 新闻'), 'AI 新闻');
  assert.equal(simplifyQuery('查一下最近的原神攻略'), '原神攻略');
  assert.equal(simplifyQuery('查一下最近的的士司机新闻'), '的士司机新闻', '不能把“的士”误删成“士”');
  assert.equal(simplifyQuery('最近的士'), '的士', '“最近的士”不能变成“士”');
  assert.equal(simplifyQuery('最近的确不错'), '的确不错', '“的确”不能被拆开');
});

test('关键词：拉丁按词、中文按 bigram', () => {
  const k = queryKeywords('OpenAI 发布 GPT-5，原神攻略');
  assert.ok(k.latin.includes('OpenAI'));
  assert.ok(k.latin.includes('GPT-5'));
  assert.ok(k.bigrams.includes('原神'));
  assert.ok(k.bigrams.includes('神攻'));
});

test('Bing 结果解析：标题/链接/摘要', () => {
  const html = `
    <ol>
      <li class="b_algo"><h2><a href="https://example.com/a?x=1&amp;y=2">标题 A</a></h2><p>摘要 A</p></li>
      <li class="b_algo"><h2><a href="https://example.com/b">标题 B</a></h2><p>摘要 B</p></li>
    </ol>`;
  const r = parseBingResults(html, 6);
  assert.equal(r.length, 2);
  assert.equal(r[0].url, 'https://example.com/a?x=1&y=2');
  assert.equal(r[0].title, '标题 A');
  assert.equal(r[0].snippet, '摘要 A');
});

test('Bing 图搜解析：HTML 实体里的 murl', () => {
  const html = `<a m="{&quot;murl&quot;:&quot;https://img.example.com/a.jpg&quot;}" ></a>
    <a m="{&quot;murl&quot;:&quot;https://img.example.com/b.jpg&quot;}"></a>`;
  assert.deepEqual(parseBingImageUrls(html, 8), [
    'https://img.example.com/a.jpg',
    'https://img.example.com/b.jpg'
  ]);
});

test('360 图搜解析：https 优先、去重、按顺序', () => {
  const data = {
    list: [
      { thumb_bak: 'http://img.example.com/a.jpg', thumb: 'https://img.example.com/a.jpg', img: 'https://img.example.com/a_big.jpg' },
      { thumb_bak: 'https://img.example.com/b.jpg' },
      { thumb: 'https://img.example.com/a.jpg' }
    ]
  };
  assert.deepEqual(parseSoImageUrls(data, 8), [
    'https://img.example.com/a.jpg',
    'https://img.example.com/b.jpg'
  ]);
});

test('站内搜索 URL：{query} / %s / 无占位符三种写法', () => {
  assert.equal(buildSiteSearchUrl('https://x/search?q={query}', 'a b'), 'https://x/search?q=a%20b');
  assert.equal(buildSiteSearchUrl('https://x/search?q=%s', 'a b'), 'https://x/search?q=a%20b');
  assert.equal(buildSiteSearchUrl('https://x/search', 'a b'), 'https://x/search?q=a%20b');
  assert.equal(buildSiteSearchUrl('https://x/search?x=1', 'a'), 'https://x/search?x=1&q=a');
});

test('图片直链提取：srcset/懒加载/相对路径/data: 丢弃/去重', () => {
  const html = `
    <img data-src="/img/a.png" src="placeholder.gif">
    <img srcset="https://cdn.example.com/b.jpg 1x, https://cdn.example.com/b2.jpg 2x">
    <img src="data:image/png;base64,xxx">
    <img src="https://cdn.example.com/a.png">`;
  const urls = extractImageUrls(html, 'https://site.example.com/page', 10);
  assert.ok(urls.includes('https://site.example.com/img/a.png'));
  assert.ok(urls.includes('https://cdn.example.com/b.jpg'));
  assert.ok(!urls.some((u) => u.startsWith('data:')));
  assert.equal(new Set(urls).size, urls.length, '不能重复');
});

test('正文提炼：去 script/style、保留文本和链接', () => {
  const html = `<html><head><style>.x{}</style><script>alert(1)</script></head>
    <body><p>正文 <b>加粗</b></p><a href="https://example.com/x">链接</a>
    <img src="https://example.com/i.png"></body></html>`;
  const d = extractPageDigest(html, 'https://example.com/', { maxChars: 6000, maxLinks: 10 });
  assert.match(d.text, /正文 加粗/);
  assert.ok(!d.text.includes('alert(1)'));
  assert.equal(d.links[0].url, 'https://example.com/x');
  assert.ok(d.images.includes('https://example.com/i.png'));
});
