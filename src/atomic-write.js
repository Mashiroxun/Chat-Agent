/**
 * 原子写工具 —— 全项目唯一的"安全落盘"入口。
 *
 * ## 为什么需要它
 *
 * 项目里原本有 13 个模块各自手写了一份「写 tmp → rename」的原子写实现
 * （memory / store / sessions / config / plugin-loader / stickers / market /
 *  reminders / community / price-feed / cache-warm / app / migrate），
 * 口径却不完全一致：
 *
 *   - 大多数用 `${file}.${process.pid}.tmp`（带 pid，并发安全）
 *   - `sessions.js` 与 `cache-warm.js` 用的是**固定名** `.tmp`
 *     → 同 PROFILE 双开或并发写时，两个进程会写同一个 tmp 文件，
 *       后写的覆盖先写的，再各自 rename → 磁盘上出现"半新半旧"的坏文件。
 *
 * 这类"同一件事有多份实现、其中几份是错的"是最容易被漏修的模式：
 * 修了一处，另外几处还在。所以收敛到这一个文件。
 *
 * ## 用法
 *
 * ```js
 * import { atomicWriteJson, atomicWriteText } from './atomic-write.js';
 *
 * atomicWriteJson(file, obj);          // 缩进 2，追加换行
 * atomicWriteJson(file, obj, 1);       // 缩进 1（对齐既有 memory.js 口径）
 * atomicWriteText(file, 'raw text');   // 原样写入
 * ```
 *
 * ## 语义保证
 *
 * 1. **父目录自动创建**（recursive）
 * 2. **临时文件名带 pid**，同机多进程并发安全
 * 3. **失败时清理临时文件**，不在磁盘上留垃圾
 * 4. rename 在同一文件系统内是原子操作 → 读者读到的是完整旧文件 or 完整新文件，
 *    永远不会读到写了一半的文件，也不会因为补偿而读到「文件不存在」的窗口。
 *    Windows 上覆盖被锁目标只做短退避重试，仍失败就原样保留旧档并返回 false；
 *    绝不通过先删/先移走旧档去赌第二次 rename
 *
 * ## 注意事项
 *
 * - 本模块只做**同步写**。这是有意为之：调用方大多是配置/状态落盘，
 *   需要在返回值前确保已持久化。异步场景请自行 fs.promises 包装。
 * - 不做 fsync。对"掉电不丢数据"有强要求的场景，需在 rename 后自行 fsync，
 *   但本项目的定位（桌面应用，非数据库）下没必要，且 fsync 代价高。
 */

import fs from 'node:fs';
import path from 'node:path';

const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EEXIST']);
const RENAME_RETRY_DELAYS_MS = [0, 10, 30, 60];

function sleepSync(ms) {
  if (!ms) return;
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* 不支持则跳过退避 */ }
}

/**
 * 原子写文本。写 `<file>.<pid>.tmp` 后 rename 覆盖目标。
 *
 * @param {string} file     目标文件绝对路径
 * @param {string} content  文本内容
 * @returns {boolean}       成功 true；失败 false（不抛，调用方可选择忽略）
 */
export function atomicWriteText(file, content) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, content, 'utf8');
    let lastError = null;
    // 2026-11-17 修（H6）：Windows 上杀毒实时扫描 / 索引器 / 编辑器会短暂独占
    // 目标文件，rename 覆盖抛 EPERM/EBUSY。只做短退避重试；绝不先 rm/rotate
    // 旧档 —— 那会让读者撞上「文件不存在」窗口，且第二次 rename 失败就丢数据。
    for (let i = 0; i < RENAME_RETRY_DELAYS_MS.length; i += 1) {
      try {
        fs.renameSync(tmp, file);
        lastError = null;
        break;
      } catch (e) {
        lastError = e;
        if (!RENAME_RETRY_CODES.has(e?.code)) break;
        if (i < RENAME_RETRY_DELAYS_MS.length - 1) sleepSync(RENAME_RETRY_DELAYS_MS[i]);
      }
    }
    if (lastError) throw lastError;
    return true;
  } catch (e) {
    // 失败时清掉临时文件，避免堆积；旧档从头到尾没被碰过。
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    // 2026-10-28 审计修：这里原来是 `throw e`，与本文档（以及 src/store.js 里
    // "失败返回 false，不抛" 的注释）互相矛盾 —— 后果是 `if (!atomicWriteJson(...))
    // return false` 这种写法**永不成立**，磁盘满 / 文件被锁时异常直接穿透到没包 try
    // 的调用点（存档保存、迁移备份），把一个"这次没写成功"放大成"整条链路失败"。
    // 现在按文档口径统一：返回 false + 记一条 error 日志，要不要当失败处理由调用方决定。
    console.error(`[atomic-write] 写入失败（${e?.code || '未知错误'}）：${file} — ${e?.message || e}`);
    return false;
  }
}

/**
 * 原子写 JSON。语义同 atomicWriteText，只是先序列化。
 *
 * @param {string} file       目标文件绝对路径
 * @param {*}      value      任意可 JSON 序列化的值
 * @param {number} [indent=2] 缩进空格数（memory.js 用 1，其余用 2）
 * @returns {boolean}
 */
export function atomicWriteJson(file, value, indent = 2) {
  // r12 修：JSON.stringify 在实参求值阶段执行，早于 atomicWriteText 的 try/catch，
  // 循环引用 / BigInt / toJSON 抛错时异常会穿透，与"失败返回 false 不抛"的契约矛盾。
  // 这里补一层序列化捕获，口径与 atomicWriteText 完全一致。
  let text;
  try {
    text = JSON.stringify(value, null, indent);
  } catch (e) {
    console.error(`[atomic-write] JSON 序列化失败（${e?.name || '未知错误'}）：${file} — ${e?.message || e}`);
    return false;
  }
  return atomicWriteText(file, text);
}

export default { atomicWriteText, atomicWriteJson };
