// 发版链路共用的版本 tag 判据（2026-11-26 白板审查）。
//
// 背景：`verify-release-tag.mjs`（发版门禁）与 `make-patch.mjs`（补丁基线）此前
// 各写一套「选上一版本 tag」的逻辑。verify 用「枚举可达 tag → 只认版本形态 → 取数值最大」，
// make-patch 却用 `git describe --tags --abbrev=0`（取"最近"且 fnmatch 会吞 -hotfix）。
// CI 因为显式传 --from 不受影响，但手动跑 make-patch 会选错基线 ——
// manifest.base 变成客户端对不上的版本串 → 全员回退全量包，补丁通道静默失效。
// 把判据收敛到这一份，两边都 import，不再有分叉。

// ── 版本号解析：与客户端 src/app.js 的 compareSemver 同构（2026-12-11 A-5）──
// 四段式（0.4.9.4）与三段式（0.4.0）并存，段数取 max(len) 逐段比；
// 预发布版低于正式版、两侧都有预发布时按点分标识逐段比（数字 < 非数字的 SemVer 口径
// 按客户端实现走 localeCompare）。校验口径一旦与客户端分裂，
// “本地全绿、客户端把更旧的预发布版判成更新”就会重新出现。
// 基线 tag 继续排除 `-hotfix` 这类维护标记；`-beta.1` 等正式预发布版可用。
const VERSION_RE = /^v?(\d+(?:\.\d+)+)(?:-([0-9A-Za-z-.]+))?(?:\+([0-9A-Za-z-.]+))?$/;

export function isValidVersion(value) {
  const m = VERSION_RE.exec(String(value || '').trim());
  if (!m) return false;
  // 预发布标识按 SemVer 原样接受；仅保留「裸 hotfix 维护 tag 不当基线」的历史口径。
  return !m[2] || !/^hotfix(?:[.-]|$)/i.test(m[2]);
}

/** 与客户端 compareSemver 的 parse 同构；预发布信息挂在数组属性上，保持旧 API 形状。 */
function parseVersion(value) {
  const s = String(value ?? '').trim().replace(/^v/i, '');
  const [coreWithPre, build] = s.split('+');
  const dash = coreWithPre.indexOf('-');
  const core = dash < 0 ? coreWithPre : coreWithPre.slice(0, dash);
  const pre = dash < 0 ? '' : coreWithPre.slice(dash + 1);
  const nums = String(core || '').split('.').map((x) => parseInt(x, 10) || 0);
  const preParts = pre === ''
    ? null
    : pre.split('.').map((x) => (/^\d+$/.test(x) ? { n: Number(x), s: x } : { n: null, s: x }));
  return { nums, preParts, build };
}

/** 返回数字段数组（兼容旧调用方）；附带 preParts/build 供 cmpSemver 做 SemVer 比较。 */
export function splitVersion(value) {
  const { nums, preParts, build } = parseVersion(value);
  return Object.assign(nums, { preParts, build });
}

export function cmpSemver(a, b) {
  const numsA = Array.isArray(a) ? a : (a?.nums || []);
  const numsB = Array.isArray(b) ? b : (b?.nums || []);
  const preA = a?.preParts ?? null;
  const preB = b?.preParts ?? null;
  const len = Math.max(numsA.length, numsB.length);
  for (let i = 0; i < len; i += 1) {
    const x = numsA[i] || 0, y = numsB[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  if (!preA && !preB) return 0;
  if (!preA) return 1;
  if (!preB) return -1;
  const plen = Math.max(preA.length, preB.length);
  for (let i = 0; i < plen; i += 1) {
    const x = preA[i], y = preB[i];
    // 预发布段更短的那个更低：1.0.0-beta < 1.0.0-beta.2（与客户端同口径）。
    if (!x) return -1;
    if (!y) return 1;
    if (x.n !== null && y.n !== null) {
      if (x.n > y.n) return 1;
      if (x.n < y.n) return -1;
    } else {
      const c = String(x.s).localeCompare(String(y.s));
      if (c > 0) return 1;
      if (c < 0) return -1;
    }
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
