// 发版包回归（2026-11-19）
//
// 事故：0.4.9.4-fixed.zip 用裸通配 `--exclude=data-*` 打包，把
//   src/data-dir.js
//   node_modules/undici/lib/web/fetch/data-url.js
// 一起删了。undici 在主进程启动链上（main.js → src/app.js → src/llm.js →
// proxy-agent.js → undici → data-url.js），缺了它 import('../src/app.js') 直接
// reject，而启动链最外层当时只落日志、不弹窗 —— 用户体感就是「双击 exe 毫无反应」。
//
// 这里锁住三件事，防止同样的包再被发出去：
//   1. make-zip.mjs 的必带文件清单包含这两处；
//   2. 打包后必须对成品 zip 跑 check-package，失败就禁止分发；
//   3. 启动链最外层 catch 必须弹可见错误框，而不是只写日志。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');

test('make-zip：必带文件包含 data-dir.js / data-url.js', () => {
  const s = read('../scripts/make-zip.mjs');
  assert.match(s, /resources\/app\/src\/data-dir\.js/);
  assert.match(s, /node_modules\/undici\/lib\/web\/fetch\/data-url\.js/);
});

test('make-zip：成品 zip 必须再过一次 check-package', () => {
  const s = read('../scripts/make-zip.mjs');
  assert.match(s, /runCheck\(out,\s*'zip'\)/);
  assert.match(s, /禁止分发/);
});

test('make-zip：不允许用裸 data-* 通配排除', () => {
  const s = read('../scripts/make-zip.mjs');
  // 只看真正传给 tar 的参数（注释里会提到历史事故，不算）。白名单方案不该再出现 --exclude。
  assert.doesNotMatch(s, /['"]--exclude/);
});

test('启动链最外层失败要弹可见错误框，而不是只写日志', () => {
  const s = read('../electron/main.js');
  const i = s.indexOf('[启动链未捕获异常]');
  assert.ok(i > 0, '必须保留启动链最外层兜底日志');
  const block = s.slice(i, i + 1800);
  assert.match(block, /QQ Agent 启动失败/);
  assert.match(block, /showDialog/);
});

test('README 的手工 tar 示例必须用 ^./ 锚定（只写 ^dist/ 不生效）', () => {
  const s = read('../README.md');
  assert.match(s, /--exclude=\^\.\/data\//, '顶层 data 必须写成 ^./data/');
  assert.match(s, /--exclude=\^\.\/resources\/app\/data\//, 'app 内的 data 也要排除');
  assert.doesNotMatch(s, /--exclude=\^data-\*\//, '不能再用会误删 data-* 的写法');
});

test('bootstrap 先写 boot.log，并对不可写的数据目录给出明确提示', () => {
  const s = read('../electron/bootstrap.js');
  assert.match(s, /boot\.log/, '启动第一行要留痕，区分"没跑起来"和"跑了但失败"');
  assert.match(s, /ensureWritable/, '加载 main.js 前要验证目录可写');
  assert.match(s, /无法写入数据目录/);
  assert.match(s, /受控文件夹/, '要提示杀软受控文件夹这一常见原因');
});

test('旧实例仍在运行时，提示先退出旧版本再启动新版本', () => {
  const s = read('../electron/main.js');
  assert.match(s, /旧实例还在时，新 exe 会被拦在这里/);
});
