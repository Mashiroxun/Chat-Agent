// 「打开文件夹」的路径校验（2026-11-26）。
// 原来桌面壳只接受 'skill' | 'plugin' 枚举、真实路径由主进程拼，渲染进程
// 传不进任意路径。卡片上新增的「打开这个模块的文件夹」需要知道**哪一个**
// 模块，于是多了一个相对路径参数 —— 它就成了不可信输入。校验收在这里
// （不 import electron，便于单测）：
//   · 只接受 'skills/…' / 'plugins/…' 这种仓库内相对路径；
//   · 拒绝盘符 / 绝对路径 / UNC / 设备路径 / 任何 `..` 段；
//   · resolve 之后再确认仍落在对应根目录内（防拼接绕过）。
//   · 2026-12-06（P2）：`resolveModuleDir` 仍只做纯路径校验；真正要交给
//     shell.openPath 之前必须再走 `resolveExistingModuleDir`，后者 realpath +
//     statSync 确认目标是**目录**。否则渲染进程传 skills/x/evil.wsf 时，
//     shell.openPath 会按 Windows 文件关联执行它，绕过渲染沙箱。
import fs from 'node:fs';
import path from 'node:path';

/**
 * 纯路径解析（不碰磁盘；单测可喂 fake root）。
 * @param {{base:string, kind:'skill'|'plugin'|string, relDir?:string|null}} opts
 * @returns {{ok:true, dir:string, root:string} | {ok:false, dir:string, root:string, reason:string}}
 */
export function resolveModuleDir({ base, kind, relDir }) {
  const rootName = kind === 'plugin' ? 'plugins' : 'skills';
  const root = path.resolve(base, rootName);
  // 没给 relDir = 打开整个 skills/ 或 plugins/（工具栏那颗钮的旧行为）。
  if (relDir == null || String(relDir).trim() === '') return { ok: true, dir: root, root };
  const raw = String(relDir).trim();
  if (raw.includes('\0')) return { ok: false, dir: '', root, reason: '路径含 NUL' };
  const rel = raw.replace(/\\/g, '/');
  if (rel.length > 240) return { ok: false, dir: '', root, reason: '路径过长' };
  // UNC / 设备路径 / 以斜杠开头的绝对路径一律拒绝。Windows 盘符、ADS 冒号
  // 也一并拒绝；`..` 只按段判断，不能靠字符串 replace 消解。
  if (rel.startsWith('//') || rel.startsWith('/') || rel.includes(':')) {
    return { ok: false, dir: '', root, reason: '路径不合法' };
  }
  if (path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) {
    return { ok: false, dir: '', root, reason: '路径不合法' };
  }
  const segs = rel.split('/');
  if (segs.some((seg) => !seg || seg === '.' || seg === '..')) {
    return { ok: false, dir: '', root, reason: '路径不合法' };
  }
  if (!rel.startsWith(`${rootName}/`)) {
    return { ok: false, dir: '', root, reason: `不在 ${rootName}/ 目录内` };
  }
  const dir = path.resolve(base, ...segs);
  if (dir !== root && !dir.startsWith(root + path.sep)) {
    return { ok: false, dir: '', root, reason: '路径越界' };
  }
  return { ok: true, dir, root };
}

/**
 * 真正交给 shell.openPath 之前的安全解析：
 *   ① 纯路径校验必须通过；
 *   ② root / 目标都必须 realpath 成功（挡住不存在的目录和坏联接）；
 *   ③ realpath 后仍必须落在 root 内（挡住 symlink / junction 指向外部）；
 *   ④ statSync 必须是目录（文件、设备、快捷方式一律拒绝）。
 *
 * @param {{base:string, kind:'skill'|'plugin'|string, relDir?:string|null, fsImpl?:typeof fs}} opts
 * @returns {{ok:true, dir:string, root:string} | {ok:false, dir:string, root:string, reason:string}}
 */
export function resolveExistingModuleDir({ base, kind, relDir, fsImpl = fs }) {
  const ruled = resolveModuleDir({ base, kind, relDir });
  if (!ruled.ok) return ruled;

  let realRoot = '';
  let realDir = '';
  try {
    realRoot = fsImpl.realpathSync(ruled.root);
    realDir = fsImpl.realpathSync(ruled.dir);
  } catch {
    return { ok: false, dir: '', root: ruled.root, reason: '目录不存在或无法访问' };
  }
  const rel = path.relative(realRoot, realDir);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    return { ok: false, dir: '', root: realRoot, reason: '目标越出模块根目录' };
  }
  let st;
  try { st = fsImpl.statSync(realDir); } catch {
    return { ok: false, dir: '', root: realRoot, reason: '目录不存在或无法访问' };
  }
  if (!st.isDirectory()) {
    return { ok: false, dir: '', root: realRoot, reason: '目标不是文件夹（拒绝打开文件）' };
  }
  return { ok: true, dir: realDir, root: realRoot };
}
