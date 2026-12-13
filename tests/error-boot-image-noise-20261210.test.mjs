// 2026-12-10（B-06）：头像/图片加载失败不应再弹“界面错误”红条。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const APP = path.resolve(import.meta.dirname, '..');
const src = fs.readFileSync(path.join(APP, 'ui/error-boot.js'), 'utf8');

test('图片资源加载失败只留 debug，不进运行时错误条', () => {
  assert.match(src, /String\(t\.tagName\)\.toUpperCase\(\) === 'IMG'/);
  assert.match(src, /图片加载失败已静音/);
  const imgBranch = src.slice(src.indexOf("=== 'IMG'"), src.indexOf("record('资源加载失败'", src.indexOf("=== 'IMG'")));
  assert.doesNotMatch(imgBranch, /record\(/, 'IMG 分支不能调用 record()，否则仍会弹错误条/刷 ERROR');
});
