// 用量页「近 30 天」首次切换的冷启动预热 —— 2026-11-20 修。
//
// 现象：打开软件后第一次点「近 30 天」会先顿一下才切过去。
// 原因：用量页默认只加载 7 天，30 天是冷缓存；点击时后端要现场汇总 30 天
//      （本机实测 ~300ms，启动期更久）。
// 修复：页面稳定后空闲预热 30 天并写入 usageDataCache，点击时同步渲染缓存，
//      后台再拉最新数据。
//
// UI 逻辑没有 DOM 测试环境，这里按项目既有 round17-static-ui 的方式做静态钉住，
// 防止后续重构把预热/缓存写入悄悄去掉。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = fs.readFileSync(path.join(APP, 'ui/app/04-archive-usage.js'), 'utf8');

test('用量页会预热近 30 天，并在点击时命中前端缓存', () => {
  assert.match(SRC, /function prefetchUsageRange\(range\)/);
  assert.match(SRC, /if \(!range \|\| range === usageRange \|\| usageDataCache\.has\(range\)\) return;/);
  assert.match(SRC, /usageDataCachePut\(range, \{ stats, st, prices: state\.modelPrices \|\| \{\} \}\)/);
  assert.match(SRC, /prefetchUsageRange\('30'\)/);
  assert.match(SRC, /requestIdleCallback/);
});

test('预热发生在主内容加载成功之后，且只预热 30 天', () => {
  const loadPlugin = SRC.indexOf('loadPluginUsage(range, { force: true })');
  const prefetch = SRC.indexOf("prefetchUsageRange('30')");
  assert.ok(loadPlugin > 0 && prefetch > loadPlugin, '预热应排在 loadPluginUsage 之后（页面先稳住）');
  assert.match(SRC, /if \(range !== '30' && !usageDataCache\.has\('30'\) && state\.tab === 'usage'\)/);
});
