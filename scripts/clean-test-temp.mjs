#!/usr/bin/env node
// 清理测试/审查留下的系统临时目录（2026-12-05）。
//
// 背景：本项目的测试夹具大量使用 `os.tmpdir()/qqagent-*`，跑一轮全量就会留下
// 一批目录。一天不清理就能堆到上万个、十几 GB（实测 22,294 个 / 13.35GB）。
// 本脚本默认 **只统计不删除**；确认后加 `--apply` 才真正删。
//
// 只用 Node 内置模块。默认只处理 1 天前的 `qqagent-*` 目录；小于这个年龄的
// 目录可能属于正在运行的测试/应用，绝不能碰。
//
// 用法：
//   node scripts/clean-test-temp.mjs                 # 只统计
//   node scripts/clean-test-temp.mjs --apply         # 删除 1 天前的
//   node scripts/clean-test-temp.mjs --days 7        # 只处理 7 天前的
//   node scripts/clean-test-temp.mjs --days 7 --apply
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function arg(name, fallback = '') {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const apply = process.argv.includes('--apply');
const days = Math.max(0, Number(arg('--days', '1')) || 1);
const tmp = os.tmpdir();
const cutoff = Date.now() - days * 86400000;

if (process.argv.includes('--help')) {
  console.log('用法：node scripts/clean-test-temp.mjs [--days N] [--apply]');
  process.exit(0);
}

let dirs = [];
try {
  dirs = fs.readdirSync(tmp, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith('qqagent-'))
    .map((e) => path.join(tmp, e.name))
    .map((p) => {
      try { return { path: p, mtimeMs: fs.statSync(p).mtimeMs }; } catch { return null; }
    })
    .filter(Boolean)
    .filter((e) => e.mtimeMs < cutoff);
} catch (error) {
  console.error(`读取临时目录失败：${error?.message ?? error}`);
  process.exit(1);
}

let bytes = 0;
let files = 0;
for (const d of dirs) {
  const stack = [d.path];
  while (stack.length) {
    const cur = stack.pop();
    let ents;
    try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of ents) {
      const p = path.join(cur, ent.name);
      if (ent.isDirectory()) { stack.push(p); continue; }
      if (!ent.isFile()) continue;
      files += 1;
      try { bytes += fs.statSync(p).size; } catch { /* 并发删掉/读不到 */ }
    }
  }
}

console.log(`临时目录：${tmp}`);
console.log(`匹配：${dirs.length} 个 qqagent-* 目录 / ${files} 个文件 / ${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`);
console.log(`条件：mtime 早于 ${days} 天前（${new Date(cutoff).toLocaleString()}）`);
if (!apply) {
  console.log('当前是 dry-run，未删除。确认后加 --apply。');
  process.exit(0);
}

let ok = 0;
let failed = 0;
for (const d of dirs) {
  try { fs.rmSync(d.path, { recursive: true, force: true }); ok += 1; }
  catch { failed += 1; }
}
console.log(`已删除 ${ok} 个目录；失败 ${failed} 个（可能被占用，下次再试）。`);
