// 数据目录维护：清理“损坏隔离副本”的重复份（2026-12-05）。
//
// 背景：config / store / sessions / memory / reminders / image-cache / plugin-loader 在
// 读到坏 JSON 时都会把原文件改名成 `<原名>.corrupt-<时间>` 再回落。这个策略本身是对的
// （绝不覆盖原始内容），但**只生成、不清理**：同一份坏文件可能在多次启动/重试里被反复
// 隔离，留下 5~10 份完全相同的副本。实测一台机器上 58 个 .corrupt-* 占 215MB，其中
// 21 个是 3 份内容的 7 次重复（单份 17.9MB）。
//
// 本模块只做**零信息损失**的清理：
//   · 只看文件名里带 `.corrupt-` 的文件；
//   · 同一“原文件名 + 文件大小”内，按 sha256 分组；
//   · 同组只保留 mtime 最新的一份，删掉其余**完全相同**的副本；
//   · 默认只处理 10 分钟前的文件，避开“当前正在隔离/写入”的窗口；
//   · 不同原文件之间即使内容相同也不互相删（避免误删另一个群/成员的恢复副本）；
//   · 文件内容不同时一份都不删，留给人工判断。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from './config.js';

const CORRUPT_MARK = '.corrupt-';
const SKIP_DIRS = new Set(['node_modules', '.git', '.zwork', 'runtime']);
const MAX_DEPTH = 6;

/** 递归收集候选文件（不跟随目录联接，避免跑出 data 根）。 */
function collectFiles(dir, depth, out) {
  if (depth > MAX_DEPTH) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) { collectFiles(full, depth + 1, out); continue; }
    if (!ent.isFile() || !ent.name.includes(CORRUPT_MARK)) continue;
    try {
      const st = fs.statSync(full);
      if (st.isFile()) out.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
    } catch { /* 单个读不到就跳过 */ }
  }
}

function sha256File(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return '';
  }
}

function baseNameOf(file) {
  const i = file.lastIndexOf(CORRUPT_MARK);
  return i >= 0 ? file.slice(0, i) : file;
}

/**
 * 清理同一原文件下内容完全相同的 `.corrupt-*` 重复副本。
 *
 * @param {object} [opts]
 * @param {string} [opts.root] 数据根目录，默认 DATA_DIR（测试可传临时目录）
 * @param {boolean} [opts.dryRun] true 只统计不删除
 * @param {number} [opts.minAgeMs] 只处理 mtime 早于 now-minAgeMs 的文件，默认 10 分钟
 * @param {(msg:string)=>void} [opts.log] 日志函数
 * @returns {{scanned:number, groups:number, removed:number, bytes:number, dryRun:boolean}}
 */
export function dedupeCorruptBackups({
  root = DATA_DIR,
  dryRun = false,
  minAgeMs = 10 * 60 * 1000,
  log = () => {}
} = {}) {
  const files = [];
  collectFiles(root, 0, files);
  const cutoff = Date.now() - Math.max(0, Number(minAgeMs) || 0);

  // 先按“原文件名 + 大小”分桶：只有可能重复的才计算 sha256。
  const buckets = new Map();
  for (const f of files) {
    if (f.mtimeMs > cutoff) continue;              // 可能正在写，别碰
    const key = `${baseNameOf(f.path)}\0${f.size}`;
    const list = buckets.get(key);
    if (list) list.push(f); else buckets.set(key, [f]);
  }

  let groups = 0;
  let removed = 0;
  let bytes = 0;
  for (const list of buckets.values()) {
    if (list.length < 2) continue;
    const byHash = new Map();
    for (const f of list) {
      const hash = sha256File(f.path);
      if (!hash) continue;
      const same = byHash.get(hash);
      if (same) same.push(f); else byHash.set(hash, [f]);
    }
    for (const same of byHash.values()) {
      if (same.length < 2) continue;
      groups += 1;
      // 保留最新的一份；其余是完全相同的副本。
      same.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const old of same.slice(1)) {
        if (!dryRun) {
          try { fs.unlinkSync(old.path); } catch { continue; }
        }
        removed += 1;
        bytes += old.size;
      }
    }
  }

  if (removed > 0) {
    log(`[data] 清理重复损坏备份 ${removed} 个（${(bytes / 1048576).toFixed(1)}MB，${groups} 组${dryRun ? '，dry-run 未删除' : ''}）`);
  }
  return { scanned: files.length, groups, removed, bytes, dryRun };
}
