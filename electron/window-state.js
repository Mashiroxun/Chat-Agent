// 窗口几何存档的解析与校验（R66）。
//
// 为什么单独一个模块：这是"记住窗口位置"最容易翻车的一步 —— 存档里的 x/y 是
// **上一次那套屏幕布局**下的坐标，换显示器 / 拔掉副屏 / 改分辨率之后可能指向
// 不存在的区域，直接照着用就会把窗口开到看不见的地方（用户会以为程序打不开）。
// 这段判定逻辑必须能被 test/ 直接跑，所以**刻意不 import electron**：
// 屏幕信息由调用方（electron/main.js）以参数传进来。
//
// 用法：
//   const parsed = parseWindowState(fs.readFileSync(file, 'utf8'));   // → 对象 | null
//   const bounds = resolveWindowBounds(parsed, screen.getAllDisplays()); // → 对象 | null
//   bounds 为 null 时，调用方应回退到默认尺寸 + 系统居中。
'use strict';

// 2026-11-13：原 960 高于全部横向响应式断点（≤900），导致窄窗紧凑布局在桌面端
// 永远不会触发。下调到 900，让既有的 @media(max-width:900) 紧凑版式真正可达；
// 默认窗口仍是 WINDOW_DEFAULT_W(1360)，正常使用无变化。
export const WINDOW_MIN_W = 900;
export const WINDOW_MIN_H = 640;
export const WINDOW_DEFAULT_W = 1360;
export const WINDOW_DEFAULT_H = 860;

/**
 * 解析存档 JSON 文本 → { x, y, width, height, maximized }。
 * 任何不合法（空文件、坏 JSON、字段缺失、非有限数）一律返回 null ——
 * 「读不出来就当没存过」比「猜一个值」安全得多。
 */
export function parseWindowState(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  let raw;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const round = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null);
  const x = round(raw.x);
  const y = round(raw.y);
  const width = round(raw.width);
  const height = round(raw.height);
  if (x === null || y === null || width === null || height === null) return null;
  // 2026-11-27 BUGHUNT-X4 BUG-4：!! 会把字符串 "false"/"0" 变成 true，
  // 手动改过状态文件或旧版本写入非布尔值时，窗口每次启动都被最大化。
  const maxRaw = raw.maximized;
  const maximized = maxRaw === true || maxRaw === 1 || maxRaw === 'true' || maxRaw === '1';
  return { x, y, width, height, maximized };
}

/**
 * 把存档几何落到**当前这套屏幕**上。
 *
 * 规则：
 *   ① 尺寸夹到最小尺寸，并以上限 = **窗口所在屏**的可用宽高（不再取所有屏的最大值）；
 *   ② 选与原矩形交集面积最大的屏幕；完全没有交集时看窗口中心点，仍没有就整体作废；
 *   ③ 位置也夹进该屏，保证 x+width ≤ 屏右、y+height ≤ 屏底（frame:false 的自绘 ✕ 才够得着）；
 *      窗口比屏幕还大时优先保住右边/下边。
 *   ④ 拿不到任何屏幕信息时作废（宁可回退默认居中，也不赌一把）。
 *
 * 注意：旧版只夹尺寸、不夹位置，且把"窗口比屏幕还大"当成合法状态；换小屏后
 * 右边缘会落在屏外。现在会把整体平移回所在屏内。Aero Snap 贴边仍按正常矩形处理。
 *
 * 坐标为负是合法的（副屏在主屏左侧/上方），这里不做 x>=0 的限制。
 *
 * @param {{x:number,y:number,width:number,height:number,maximized?:boolean}} state
 * @param {Array<{workArea:{x:number,y:number,width:number,height:number}}>} displays
 * @returns {{x:number,y:number,width:number,height:number,maximized:boolean}|null}
 */
export function resolveWindowBounds(state, displays, opts = {}) {
  if (!state || typeof state !== 'object') return null;
  const minW = Number.isFinite(opts.minW) ? opts.minW : WINDOW_MIN_W;
  const minH = Number.isFinite(opts.minH) ? opts.minH : WINDOW_MIN_H;

  const list = Array.isArray(displays) ? displays : [];
  const areas = list
    .map((d) => (d && typeof d === 'object' ? d.workArea : null))
    .filter((a) => a && typeof a === 'object'
      && Number.isFinite(a.x) && Number.isFinite(a.y)
      && Number.isFinite(a.width) && Number.isFinite(a.height));
  if (!areas.length) return null;

  // ⚠️ 2026-11-18 修（P2）：加上限。原实现只有下限，"窗口比屏幕还大属于合法"
  //   在换了小屏之后会让窗口右边缘 / 底边缘落到屏幕外 —— 主窗口是 frame:false，
  //   自绘的 ✕ 在右上角，用户既关不掉也拖不回来（readWidgetBounds 已有 600 上限，
  //   主窗口没有）。
  // 2026-11-23 修（P2）：上限不能低于最小窗口尺寸。否则在比 minW/minH 还小的
  // 屏幕（低分辨率/高缩放/竖屏/远程桌面）上，width 被夹到 maxW < minW，但建窗时
  // BrowserWindow 的 minWidth/minHeight 又把它撑回 minW → 右/下边缘出屏，正是
  // 本修复声称要解决的"自绘 ✕ 关不掉"故障。上限至少抬到下限，保持三处口径一致。
  const roundOr = (v, fallback) => (Number.isFinite(v) ? Math.round(v) : fallback);
  const rawW = Math.max(1, roundOr(state.width, minW));
  const rawH = Math.max(1, roundOr(state.height, minH));
  const rawX = roundOr(state.x, 0);
  const rawY = roundOr(state.y, 0);

  // 2026-11-23 修（P2）：先选“窗口实际所在的那块屏”（与原矩形交集面积最大；
  //   完全无交集时看窗口中心点）。旧实现用所有屏幕里最大的宽高当上限 ——
  //   双屏时副屏窗口会被主屏放大，且 x/y 从不校正，换小屏后右边缘/自绘 ✕
  //   仍可能落在屏外。
  let target = null;
  let best = 0;
  for (const a of areas) {
    const iw = Math.max(0, Math.min(rawX + rawW, a.x + a.width) - Math.max(rawX, a.x));
    const ih = Math.max(0, Math.min(rawY + rawH, a.y + a.height) - Math.max(rawY, a.y));
    const s = iw * ih;
    if (s > best) { best = s; target = a; }
  }
  if (!target) {
    const cx = rawX + rawW / 2;
    const cy = rawY + rawH / 2;
    target = areas.find((a) => cx >= a.x && cx < a.x + a.width && cy >= a.y && cy < a.y + a.height) || null;
  }
  if (!target) return null;   // 完全不在任何屏幕上：交给调用方回默认居中

  const maxW = Math.max(minW, target.width);
  const maxH = Math.max(minH, target.height);
  const width = Math.min(Math.max(minW, rawW), maxW);
  const height = Math.min(Math.max(minH, rawH), maxH);

  // 位置也夹进该屏：保证 x+width ≤ 屏右、y+height ≤ 屏底。
  // 若窗口比屏幕还大（低分辨率 + minW 下限），优先保住右边/下边 ——
  // frame:false 的关闭按钮在右上角，宁可左边超出也要让 ✕ 够得着。
  const maxX = target.x + target.width - width;
  const maxY = target.y + target.height - height;
  const x = maxX >= target.x ? Math.min(Math.max(rawX, target.x), maxX) : maxX;
  const y = maxY >= target.y ? Math.min(Math.max(rawY, target.y), maxY) : maxY;

  return { x, y, width, height, maximized: !!state.maximized };
}
