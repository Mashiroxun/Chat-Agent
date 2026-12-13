// 成员记忆文件名：memory.js 与 migrate.js 共用同一份实现。
//
// 2026-12-04：旧实现把名字里所有非法字符替换成 _ 并截断，🐱/🐶 都落到
// `_n__.json`、`a b`/`a_b` 都落到 `_n_a_b.json` —— 两个不同的人共用一份文件、
// 互相覆盖。现在对"被清洗/截断"的名字追加原始值短哈希；数字 QQ 号文件名不变。
// 旧文件名仍由 legacyMemberFileName 提供，用于读取已有数据（不丢历史）。
import { createHash } from 'node:crypto';

/** 短哈希：给"会被清洗/截断的名字"一个稳定且不碰撞的后缀。 */
export function shortHash(value) {
  try {
    return createHash('sha1').update(String(value)).digest('hex').slice(0, 10);
  } catch {
    return Math.random().toString(16).slice(2, 12);
  }
}

/** 旧版文件名（保留它只为了读取已存在的记忆，不用于新写入）。 */
export function legacyMemberFileName(userId, name = '') {
  if (String(userId ?? '').trim()) {
    const id = String(userId).trim();
    return /^\d+$/.test(id) ? `${id}.json` : `u_${id.replace(/[^a-z0-9_]/gi, '_')}.json`;
  }
  const safe = String(name || 'unknown').trim().replace(/[^a-z0-9_\u4e00-\u9fa5]/gi, '_').slice(0, 40);
  return `_n_${safe || 'unknown'}.json`;
}

/** 带哈希的备用文件名：只要旧名可能被多个不同身份共用，就落到这里。 */
export function hashedMemberFileName(userId, name = '') {
  if (String(userId ?? '').trim()) {
    const id = String(userId).trim();
    if (/^\d+$/.test(id)) return `${id}.json`;
    const safe = id.replace(/[^a-z0-9_]/gi, '_').slice(0, 32) || 'x';
    return `u_${safe}_${shortHash(id)}.json`;
  }
  const raw = String(name || 'unknown').trim() || 'unknown';
  const safe = raw.replace(/[^a-z0-9_\u4e00-\u9fa5]/gi, '_').slice(0, 40) || 'unknown';
  return `_n_${safe}_${shortHash(raw)}.json`;
}

/**
 * 新写入优先使用的文件名。
 * 纯安全、未截断的名字保持旧文件名（兼容已有数据）；任何被清洗或截断的名字
 * 追加原始值的短哈希，保证不同名字落到不同文件。
 */
export function memberFileName(userId, name = '') {
  const id = String(userId ?? '').trim();
  if (id) {
    if (/^\d+$/.test(id)) return `${id}.json`;       // QQ 号本身唯一，格式不变
    const raw = id;
    const safe = raw.replace(/[^a-z0-9_]/gi, '_').slice(0, 32) || 'x';
    return `u_${safe}_${shortHash(raw)}.json`;
  }
  const raw = String(name || 'unknown').trim() || 'unknown';
  const safe = raw.replace(/[^a-z0-9_\u4e00-\u9fa5]/gi, '_').slice(0, 40) || 'unknown';
  if (raw === safe) return `_n_${safe}.json`;       // 安全名沿用旧格式
  return `_n_${safe}_${shortHash(raw)}.json`;
}
