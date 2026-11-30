// 第三方 project.json 相对路径的 containment 闸（2026-11-19 从 core.js 提为共享）。
//
// 背景（第五轮 P3 的"成对实现"回归型缺口）：恶意创意工坊壁纸把 preview/file 写成
// `../../` 就能指向库外文件 —— core.js 的扫描路径早就过了这道闸（N6 修），而
// theme.js 的主题跟随（preview 复制）是独立实现、没有同步，默认 8 秒一 tick 地
// 把任意本机文件复制进 data/ui/bg-*.jpg。同一份判据必须只有一份实现。
import fs from 'node:fs';
import path from 'node:path';

/**
 * @param {string} dir 基目录（壁纸库目录）
 * @param {string} rel 第三方清单里声明的相对路径
 * @returns {string} 校验通过返回绝对路径；逃逸 / 绝对路径 / 空串返回 ''
 */
export function safeJoinInside(dir, rel) {
  const s = String(rel ?? '').trim();
  if (!s) return '';
  // 文档口径是“绝对路径一律拒绝”；旧实现只靠 relative 判逃逸，绝对路径指向
  // 基目录内部时会被放行。调用方传的都是相对清单路径，收紧不影响正常壁纸。
  if (path.isAbsolute(s) || /^[a-zA-Z]:[\\/]/.test(s)) return '';
  const base = path.resolve(dir);
  const abs = path.resolve(base, s);
  const relCheck = path.relative(base, abs);
  if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) return '';
  // 2026-11-27 修（P3 深度防御）：path.relative 挡不住 symlink/junction。
  // 创意工坊目录里若有一个指向库外的 preview 链接，原实现会把外部文件
  // 复制进 data/ui/bg-*.jpg（theme.js 每 8 秒一拍）。realpath 后再比一次；
  // 路径尚不存在时保持原来的词法路径（调用方本来就会再查 existsSync），
  // 这样既挡住已存在的 symlink，又不改变“只做路径校验”的旧契约。
  try {
    const realBase = fs.realpathSync(base);
    const realAbs = fs.realpathSync(abs);
    const rr = path.relative(realBase, realAbs);
    if (!rr || rr === '..' || rr.startsWith('..' + path.sep) || path.isAbsolute(rr)) return '';
    return realAbs;
  } catch {
    return abs;
  }
}

