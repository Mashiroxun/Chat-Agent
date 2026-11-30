// 「打开文件夹」的路径校验（2026-11-26）。
// 原来桌面壳只接受 'skill' | 'plugin' 枚举、真实路径由主进程拼，渲染进程
// 传不进任意路径。卡片上新增的「打开这个模块的文件夹」需要知道**哪一个**
// 模块，于是多了一个相对路径参数 —— 它就成了不可信输入。校验收在这里
// （不 import electron，便于单测）：
//   · 只接受 'skills/…' / 'plugins/…' 这种仓库内相对路径；
//   · 拒绝盘符 / 绝对路径 / 任何 `..` 段；
//   · resolve 之后再确认仍落在对应根目录内（防拼接绕过）。
import path from 'node:path';

/**
 * @param {{base:string, kind:'skill'|'plugin'|string, relDir?:string|null}} opts
 * @returns {{ok:true, dir:string, root:string} | {ok:false, dir:string, root:string, reason:string}}
 */
export function resolveModuleDir({ base, kind, relDir }) {
  const rootName = kind === 'plugin' ? 'plugins' : 'skills';
  const root = path.join(base, rootName);
  // 没给 relDir = 打开整个 skills/ 或 plugins/（工具栏那颗钮的旧行为）。
  if (relDir == null || String(relDir).trim() === '') return { ok: true, dir: root, root };
  const rel = String(relDir).trim().replace(/\\/g, '/');
  if (rel.length > 240) return { ok: false, dir: '', root, reason: '路径过长' };
  if (path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel) || rel.split('/').includes('..')) {
    return { ok: false, dir: '', root, reason: '路径不合法' };
  }
  if (!rel.startsWith(`${rootName}/`)) {
    return { ok: false, dir: '', root, reason: `不在 ${rootName}/ 目录内` };
  }
  const dir = path.resolve(base, rel);
  if (dir !== root && !dir.startsWith(root + path.sep)) {
    return { ok: false, dir: '', root, reason: '路径越界' };
  }
  return { ok: true, dir, root };
}
