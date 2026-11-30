// 发版链路共用的版本 tag 判据（2026-11-26 白板审查）。
//
// 背景：`verify-release-tag.mjs`（发版门禁）与 `make-patch.mjs`（补丁基线）此前
// 各写一套「选上一版本 tag」的逻辑。verify 用「枚举可达 tag → 只认版本形态 → 取数值最大」，
// make-patch 却用 `git describe --tags --abbrev=0`（取"最近"且 fnmatch 会吞 -hotfix）。
// CI 因为显式传 --from 不受影响，但手动跑 make-patch 会选错基线 ——
// manifest.base 变成客户端对不上的版本串 → 全员回退全量包，补丁通道静默失效。
// 把判据收敛到这一份，两边都 import，不再有分叉。

// ── 版本号解析：必须与客户端 src/app.js 的 compareSemver 完全同构 ───────────
// 坑（2026-11-14 实测）：本项目版本号是**四段式**（0.4.9.4），而线上 version.json
// 历史上只有三段（0.4.0）。客户端为此把段数改成取 max(len) 逐段比较 —— 若
// 写死三段，第一件事就是把 v0.4.9.4 判成"非规范 tag"直接拒绝发布。
// 所以照搬同一套语义：按 . 切段、逐段 parseInt（非数字按 0）、段数取两侧最大值。
// 校验口径一旦与客户端分裂，"本地全绿、用户收不到"就会重新出现。
export function isValidVersion(value) {
  const s = String(value || '').trim();
  return /^v?\d+(?:\.\d+)+$/.test(s);      // 至少两段，且每段都是纯数字
}

export function splitVersion(value) {
  return String(value || '').trim().replace(/^v/i, '').split('.')
    .map((x) => parseInt(x, 10) || 0);
}

export function cmpSemver(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x !== y) return x - y;
  }
  return 0;
}

/**
 * 基线相邻性分三档（2026-11-14 修订）：跨段发布（0.4.9.x → 0.4.10.0）时 v0.4.9.3
 * 恰恰就是上一版，其用户能正常吃补丁 —— 报 warn 属误报，而常态误报会稀释其它真警告。
 *   'adjacent' 前缀相同、末段差 1  → 静默
 *   'gap'      前缀相同、末段跳号  → warn（真信号：中间版本可能没打 tag）
 *   'cross'    前缀不同（跨段发布）→ note 一行事实，不占警告位
 * 段数不同的情况（三段 vs 四段）按 0 补齐到等长再比。
 */
export function compareBaselineAdjacency(prev, cur) {
  const n = Math.max(prev.length, cur.length);
  const a = [...prev, ...Array(n - prev.length).fill(0)];
  const b = [...cur, ...Array(n - cur.length).fill(0)];
  const samePrefix = a.slice(0, n - 1).every((v, i) => v === b[i]);
  if (!samePrefix) return 'cross';          // 跨段：正常 minor/major 发布
  const gap = b[n - 1] - a[n - 1];
  if (gap === 1) return 'adjacent';
  return 'gap';                             // 同前缀但跳号
}

/**
 * 从一份 `git tag --list` 文本里挑出上一版本 tag：
 * 枚举所有可达 tag → 只认版本形态 → 取数值最大。
 * 不用 describe 的原因：fnmatch 的 `*` 会吞 `-hotfix`（实测 `--match 'v[0-9]*'`
 * 会选中 v0.4.9.4-hotfix），且 describe 取"最近"而非"数值最大"，
 * backport / 回移提交上两者会分歧。
 * @param {string} listed `git tag --list --merged <ref>` 的输出
 * @param {string} exclude 当前版本（可带/不带 v）；默认空串。打完 tag 再生成补丁时，
 *   HEAD 已经挂上当前版本 tag，必须排除它，否则会选到"自己"、产出空补丁并静默成功。
 * @returns {string} 版本 tag（没有就返回空串）
 */
export function pickPrevVersionTagFromList(listed, exclude = '') {
  const ex = String(exclude || '').trim();
  const exV = isValidVersion(ex) ? splitVersion(ex) : null;
  let best = '';
  let bestV = null;
  for (const name of String(listed || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
    if (!isValidVersion(name)) continue;        // baseline / hotfix-x / v0.4.9.4-hotfix 天然出局
    const v = splitVersion(name);
    if (exV && cmpSemver(v, exV) === 0) continue;   // 同数值的不同写法（v0.4.9.6 / 0.4.9.6）都排除
    if (!bestV || cmpSemver(v, bestV) > 0) { best = name; bestV = v; }
  }
  return best;
}
