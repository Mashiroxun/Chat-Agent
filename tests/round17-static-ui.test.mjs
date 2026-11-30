// 第十五轮（2026-11-19）：前端静态层回归网。
//
// 背景：前十四轮说的「全项目 100% 逐行」只覆盖 .js/.mjs/.cjs —— ui/ 与插件面板的
// HTML/CSS 从未进入口径。静态层不是没有执行面：7 个页面带内联脚本，市场页还会把
// 远端字段拼进 innerHTML/href。本文件把这一层最容易回归的几条钉住：
//
//   1. 窗口标题里的版本号跟 package.json 走（0.4.9.5 曾漏改，仍写 0.4.9.4）
//   2. ui/index.html 的 meta CSP 与 src/app.js 的响应头逐条一致（双份取交集）
//   3. 市场页的 downloadUrl 必须过 safeHttpUrl，不能裸进 href
//   4. 静态页不出现内联事件处理器 / javascript: 链接（CSP 依赖）
//   5. 跨源脚本必须带 SRI；CSS 不加载外网资源
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const stripHtmlComments = (s) => s.replace(/<!--[\s\S]*?-->/g, '');
const stripCssComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');

const STATIC_PAGES = [
  'ui/index.html', 'ui/landing.html', 'ui/widget.html',
  'ui/plugin-market/index.html', 'ui/skill-market/index.html', 'ui/persona-plaza/index.html',
  'ui/desktop-pet/pet.html', 'ui/desktop-pet/pet-chat.html', 'ui/desktop-pet/dev-chat.html',
  'ui/desktop-pet/usage-card.html', 'ui/desktop-pet/speech.html',
  'plugins/sticker/panel/viewer.html',
  'plugins/mem-layered/tools/curve-sim.html',
  'plugins/mem-layered/docs/human-like-memory.html'
];

const STYLE_FILES = [
  'ui/01-base.css', 'ui/02-shell.css', 'ui/03-workspace.css', 'ui/04-usage.css',
  'ui/05-dialogs.css', 'ui/06-stage.css', 'ui/07-connect.css', 'ui/desktop-pet-panel.css',
  'ui/desktop-pet/pet.css', 'ui/desktop-pet/pet-chat.css', 'ui/desktop-pet/dev-chat.css',
  'ui/desktop-pet/usage-card.css', 'ui/desktop-pet/daimeow-effects.css',
  'plugins/sticker/panel/viewer.css'
];

test('窗口标题的版本号与 package.json 一致', () => {
  const version = JSON.parse(read('package.json')).version;
  const title = read('ui/index.html').match(/<title>([^<]*)<\/title>/)?.[1] || '';
  assert.ok(title.includes(`v${version}`), `ui/index.html 标题「${title}」未跟上 v${version}`);
});

test('ui/index.html 的 meta CSP 与响应头 CSP 逐条一致', () => {
  const meta = read('ui/index.html').match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i)?.[1];
  assert.ok(meta, 'ui/index.html 缺少 meta CSP');
  const app = read('src/app.js');
  for (const directive of meta.split(';').map((s) => s.trim()).filter(Boolean)) {
    assert.ok(app.includes(`"${directive}"`), `src/app.js 的响应头缺少 CSP 指令：${directive}`);
  }
  // meta 版本会被浏览器忽略 frame-ancestors，这条只应出现在响应头里
  assert.ok(/frame-ancestors 'none'/.test(app), 'src/app.js 的响应头缺少 frame-ancestors');
});

test('市场页：远端 downloadUrl 只能经 safeHttpUrl 进 href', () => {
  for (const rel of ['ui/plugin-market/index.html', 'ui/skill-market/index.html']) {
    const src = read(rel);
    assert.ok(/(?:function\s+safeHttpUrl|safeHttpUrl\s*=)/.test(src), `${rel} 缺少 safeHttpUrl`);
    assert.ok(src.includes('safeHttpUrl(x.downloadUrl)'), `${rel} 未对 downloadUrl 做协议断言`);
    assert.ok(!src.includes('href="${esc(x.downloadUrl)}"'), `${rel} 仍存在裸 downloadUrl href`);
  }
});

test('静态页不出现内联事件处理器与 javascript: 链接', () => {
  for (const rel of STATIC_PAGES) {
    const src = stripHtmlComments(read(rel));
    const handler = src.match(/\son[a-z]+\s*=\s*["'][^"']*["']/i);
    assert.equal(handler, null, `${rel} 出现内联事件处理器：${handler?.[0]}`);
    const jsHref = src.match(/href\s*=\s*["']\s*javascript:/i);
    assert.equal(jsHref, null, `${rel} 出现 javascript: 链接`);
  }
});

test('跨源脚本带 SRI，CSS 不加载外网资源', () => {
  for (const rel of STATIC_PAGES) {
    const src = stripHtmlComments(read(rel));
    for (const tag of src.match(/<script\b[^>]*\bsrc\s*=\s*["'](?:https?:)?\/\/[^"']+["'][^>]*>/gi) || []) {
      assert.ok(/\bintegrity\s*=\s*["']sha(?:384|512)-/.test(tag), `${rel} 的跨源脚本缺少 SRI：${tag.slice(0, 120)}`);
    }
  }
  for (const rel of STYLE_FILES) {
    const src = stripCssComments(read(rel));
    const remote = src.match(/url\(\s*['"]?(?:https?:)?\/\//i);
    assert.equal(remote, null, `${rel} 加载了外网资源：${remote?.[0]}`);
    assert.ok(!/@import\s+(?:url\()?['"]?(?:https?:)?\/\//i.test(src), `${rel} 存在外网 @import`);
  }
});
