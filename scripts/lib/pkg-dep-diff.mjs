/**
 * package.json「补丁带不动」字段的结构化比对（make-patch.mjs 与 verify-release-tag.mjs 共用）。
 *
 * 背景：早期两脚本各自用 `git diff -U0` 的文本行 includes('"dependencies"') 判断依赖是否变更。
 * 只改依赖块**内部条目版本**（如 undici ^6.28.0 → ^6.29.0）时，改动行是 `+ "undici": ...`，
 * 不含任何键名字面量 → 漏判 → 带依赖变更的补丁发出去，用户装上因依赖版本不符直接崩。
 * 抽成共享模块后：① 两道门禁（verify 警告 / make-patch 拒绝）口径物理上同一份实现，永不漂移；
 *                  ② 测试可直接 import 生产函数做行为断言，不再"复刻函数体"造成假通过。
 *
 * 覆盖字段：依赖四类 + overrides + 模块系统关键字段。version 不在列表里 → 天然豁免
 * （发版改版本号是正常动作）。
 */

export const PKG_CRITICAL_FIELDS = [
  'dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'overrides',
  'engines', 'type', 'main', 'imports', 'exports'
];

/**
 * 规范化一个字段值用于比较。
 * - null / undefined（字段缺失）→ null
 * - 对象（含空对象 {}）→ 按键排序后的 entries JSON；空对象得到 '[]'，与"缺失 null"区分
 *   ⚠️ 不把 {} 归一成缺失：`"exports": {}`（Node 语义＝封禁所有子路径导出）与删除 exports
 *      （＝开放所有子路径）语义相反，归一会把这种反转漏判。区分后最多"多报一次全量包"，
 *      是安全的 fail-close 方向。
 * - 其它（字符串 / 数组）→ JSON.stringify；数组不排序（exports/imports 可为数组，顺序即语义）。
 */
function norm(v) {
  if (v == null) return null;
  if (typeof v === 'object' && !Array.isArray(v)) {
    const entries = Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return JSON.stringify(entries);
  }
  return JSON.stringify(v);
}

/**
 * 返回 basePkg 与 headPkg 之间发生变化的 critical 字段名数组（空数组＝无变更）。
 * 任一包取不到时返回空数组——调用方需自行决定 fail-open/fail-close 策略
 * （make-patch 取不到基线包时应拒绝出补丁；verify 取不到时应给出明确告警）。
 */
export function packageCriticalChanges(basePkg, headPkg) {
  const changed = [];
  if (!basePkg || !headPkg) return changed;
  for (const key of PKG_CRITICAL_FIELDS) {
    if (norm(basePkg[key]) !== norm(headPkg[key])) changed.push(key);
  }
  return changed;
}
